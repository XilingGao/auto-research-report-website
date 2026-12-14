"""Serve sealed public bytes through opened FDs, with representation-specific validators."""

import hashlib
import mimetypes
import os
import re
from pathlib import Path

from starlette.exceptions import HTTPException
from starlette.responses import Response, StreamingResponse

from .report_release import (
    CHUNK_SIZE,
    ENCODINGS_MANIFEST,
    ENCODINGS_MANIFEST_SCHEMA,
    HEX64,
    MAX_JSON_BYTES,
    REPORTS_V2,
    SafeDirectory,
    is_immutable_report_path,
    is_internal_path,
    safe_relative_path,
    strict_json_loads,
    validate_encodings,
    validate_schema,
)
from .security import (
    CANONICAL_PATH_KEY,
    STATIC_CACHE_MARKER_KEY,
    CacheTier,
    StaticCacheMarker,
    canonicalize_request_path,
    error_response,
    is_forbidden_path,
)

RECEIPT_NAME = "workbench-release.json"
VITE_HASH = re.compile(
    r"^assets/[A-Za-z0-9._-]+-(?:[0-9a-f]{8,}|(?=[A-Za-z0-9_-]{8,}\.)(?=.*[A-Z0-9_])[A-Za-z0-9_-]{8,})\.[A-Za-z0-9]+$"
)


def cache_tier(path, immutable_assets):
    name = path.lstrip("/")
    if path in {"/", "/index.html"}:
        return CacheTier.HTML_ENTRY
    if (
        name in immutable_assets
        or is_immutable_report_path(name)
        or re.fullmatch(r"group-research/versions/[0-9a-f]{64}/.+", name)
    ):
        return CacheTier.IMMUTABLE
    if name in {
        "word-reports/catalog.json",
        "word-reports/flow-index.json",
        "word-reports/topics.json",
        "group-research/index.json",
    }:
        return CacheTier.INDEX_SHORT
    if name == "theme-init.js" or name.startswith(("evidence/", "data/")):
        return CacheTier.STATIC_MEDIUM
    return CacheTier.NO_STORE


def _header_values(scope, name):
    return [v.decode("latin-1") for k, v in scope.get("headers", []) if k.lower() == name]


def negotiate_encoding(values, has_gzip):
    """Default to identity when absent/empty; honor explicit gzip preferences.

    Gzip wins equal quality; wildcard quality also applies to implicit identity.
    Invalid quality values are unacceptable; duplicate codings use the lowest q.
    """
    if not values:
        return "identity"
    quality = {}
    for entry in ",".join(values).split(","):
        if not entry.strip():
            continue
        parts = [part.strip() for part in entry.split(";")]
        coding = parts[0].lower()
        q = 1.0
        if len(parts) > 1:
            match = re.fullmatch(r"q\s*=\s*(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)", parts[1], re.I)
            q = float(match[1]) if match and len(parts) == 2 else 0.0
        quality[coding] = min(quality.get(coding, q), q)
    if not quality:
        return "identity"
    if "gzip" in quality and "identity" not in quality and "*" not in quality:
        return "gzip" if has_gzip and quality["gzip"] > 0 else "identity"
    star = quality.get("*")
    identity_q = (
        quality["identity"] if "identity" in quality else (star if star is not None else 1.0)
    )
    gzip_q = quality.get("gzip", star if star is not None else 0.0) if has_gzip else 0.0
    if gzip_q > 0 and gzip_q >= identity_q:
        return "gzip"
    if identity_q > 0:
        return "identity"
    return None


def _not_modified(values, etag):
    # Entity tags can contain commas; do not split quoted opaque tags.
    for value in values:
        if value.strip() == "*":
            return True
        for match in re.finditer(r'(?:^|,)\s*(?:W/)?("[^"\x00-\x20\x7f]*")\s*(?=,|$)', value):
            if match[1] == etag:
                return True
    return False


def _byte_range(value, size):
    """None means ignore unsupported/malformed ranges; False means unsatisfiable."""
    match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", value.strip())
    if not match or not any(match.groups()):
        return None
    left, right = match.groups()
    if len(left) > 20 or len(right) > 20:
        return False
    if not left:
        suffix = int(right)
        return (max(0, size - suffix), size - 1) if size and suffix else False
    start = int(left)
    end = min(int(right), size - 1) if right else size - 1
    return (start, end) if start < size and start <= end else False


class WorkbenchStaticFiles:
    def __init__(self, directory, *, cache_token=None, live_reports=None):
        self.directory = Path(directory).absolute()
        self.cache_token = cache_token
        self.live_reports = live_reports
        with SafeDirectory(self.directory) as root:
            receipt = strict_json_loads(root.read(RECEIPT_NAME, limit=MAX_JSON_BYTES))
            if (
                not isinstance(receipt, dict)
                or receipt.get("format") != "research-workbench-web-v1"
                or receipt.get("api") != "same-origin"
                or receipt.get("base") != "/"
                or receipt.get("mode") != "workbench"
                or not isinstance(receipt.get("sourceCommit"), str)
                or not re.fullmatch(r"[0-9a-f]{40}", receipt["sourceCommit"])
                or not isinstance(receipt.get("files"), dict)
                or "index.html" not in receipt["files"]
            ):
                raise ValueError("a reviewed same-origin workbench build receipt is required")
            files = {}
            try:
                for name, expected in receipt["files"].items():
                    safe_relative_path(name)
                    if (
                        Path(name).suffix.lower()
                        in {".db", ".sqlite", ".sqlite3", ".key", ".pem", ".log"}
                        or not isinstance(expected, str)
                        or not re.fullmatch(HEX64, expected)
                    ):
                        raise ValueError("workbench static artifact verification failed")
                    digest = hashlib.sha256()
                    size = 0
                    with os.fdopen(root.open(name), "rb") as stream:
                        sealed_size = os.fstat(stream.fileno()).st_size
                        while chunk := stream.read(CHUNK_SIZE):
                            size += len(chunk)
                            if size > sealed_size:
                                raise ValueError(
                                    "workbench static artifact changed during verification"
                                )
                            digest.update(chunk)
                    if digest.hexdigest() != expected:
                        raise ValueError("workbench static artifact verification failed")
                    files[name] = {"sha256": expected, "size": size}
                self.encodings, self.immutable_assets = self._encodings(root, files)
            except OSError:
                raise ValueError("workbench static artifact verification failed") from None
        self.files = files
        self.allowed_files = frozenset(files)
        self.source_commit = receipt["sourceCommit"]

    @staticmethod
    def _encodings(root, files):
        try:
            root.stat(ENCODINGS_MANIFEST)
            present = True
        except FileNotFoundError:
            present = False
        try:
            root.stat("encoded")
            encoded_present = True
        except FileNotFoundError:
            encoded_present = False
        declared = {name for name in files if name.startswith("encoded/")}
        if not present:
            if encoded_present or declared or ENCODINGS_MANIFEST in files:
                raise ValueError("unsealed encoding sidecars")
            return {}, frozenset(name for name in files if VITE_HASH.fullmatch(name))
        if ENCODINGS_MANIFEST not in files:
            raise ValueError("unsealed encoding manifest")
        manifest = strict_json_loads(
            root.read(
                ENCODINGS_MANIFEST, size=files[ENCODINGS_MANIFEST]["size"], limit=MAX_JSON_BYTES
            )
        )
        validate_schema(manifest, ENCODINGS_MANIFEST_SCHEMA)
        encodings = validate_encodings(root, files, manifest["files"])
        covered = {v["gzipPath"] for v in encodings.values()}
        if covered != declared:
            raise ValueError("unsealed encoding sidecars")
        for encoding in encodings.values():
            if files[encoding["gzipPath"]] != {
                "sha256": encoding["gzipSha256"],
                "size": encoding["gzipSize"],
            }:
                raise ValueError("encoding receipt mismatch")
        actual = set()
        if encoded_present:
            with root.child("encoded") as encoded:
                actual = {"encoded/" + path for path in encoded.inventory()}
        if actual != covered:
            raise ValueError("unsealed encoding sidecars")
        immutable = (
            frozenset(
                name
                for name in manifest["immutableAssets"]
                if name.startswith("assets/") and name in files
            )
            if "immutableAssets" in manifest
            else frozenset(name for name in files if VITE_HASH.fullmatch(name))
        )
        return encodings, immutable

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return
        path = (
            scope.get(CANONICAL_PATH_KEY)
            if CANONICAL_PATH_KEY in scope
            else canonicalize_request_path(scope)
        )
        if path is None or is_forbidden_path(path):
            raise HTTPException(404)
        name = "index.html" if path == "/" else path.lstrip("/")
        try:
            safe_relative_path(name)
        except ValueError:
            raise HTTPException(404) from None
        if is_internal_path(name):
            raise HTTPException(404)
        if scope["method"] not in {"GET", "HEAD"}:
            raise HTTPException(405)
        snapshot = (
            self.live_reports.acquire()
            if self.live_reports is not None
            and name.startswith(("word-reports/", "feedback-pages/"))
            else None
        )
        if (
            snapshot is not None
            and name.startswith("feedback-pages/")
            and snapshot.release_format != REPORTS_V2
        ):
            snapshot.release()
            snapshot = None
        root = None
        descriptors = []
        try:
            files = snapshot.files if snapshot else self.files
            encodings = snapshot.encodings if snapshot else self.encodings
            if name not in files:
                raise HTTPException(404)
            try:
                root = snapshot.root if snapshot else SafeDirectory(self.directory)
                identity = files[name]
                identity_fd = root.open(name, size=identity["size"])
                descriptors.append(identity_fd)
                encoding = encodings.get(name)
                if encoding:
                    gzip_fd = root.open(encoding["gzipPath"], size=encoding["gzipSize"])
                    descriptors.append(gzip_fd)
            except (OSError, ValueError):
                raise HTTPException(404) from None
            selected = negotiate_encoding(
                _header_values(scope, b"accept-encoding"), encoding is not None
            )
            if selected is None:
                response = error_response(406, "not_acceptable", "No acceptable representation.")
                if scope["method"] == "HEAD":
                    response.body = b""
                await response(scope, receive, send)
                return
            compressed = selected == "gzip"
            fd = gzip_fd if compressed else identity_fd
            size = encoding["gzipSize"] if compressed else identity["size"]
            digest = encoding["gzipSha256"] if compressed else identity["sha256"]
            etag = f'"sha256-{digest}{"-gzip" if compressed else ""}"'
            media_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
            if media_type.startswith("text/") or media_type in {
                "application/javascript",
                "application/json",
            }:
                media_type += "; charset=utf-8"
            headers = {"ETag": etag, "Content-Type": media_type, "Content-Length": str(size)}
            if snapshot is not None:
                headers["X-Reports-Snapshot-Id"] = snapshot.snapshot_id
            if encoding:
                headers["Vary"] = "Accept-Encoding"
            if compressed:
                headers["Content-Encoding"] = "gzip"
            else:
                headers["Accept-Ranges"] = "bytes"
            status = 304 if _not_modified(_header_values(scope, b"if-none-match"), etag) else 200
            if status == 304:
                for key in ("Content-Length", "Content-Type", "Content-Encoding", "Accept-Ranges"):
                    headers.pop(key, None)
            start, length = 0, size
            if status == 200 and scope["method"] == "GET" and not compressed:
                ranges = _header_values(scope, b"range")
                if_range = _header_values(scope, b"if-range")
                if len(ranges) == 1 and (not if_range or if_range == [etag]):
                    selected_range = _byte_range(ranges[0], size)
                    if selected_range is False:
                        status = 416
                        headers["Content-Range"] = f"bytes */{size}"
                        headers["Content-Length"] = "0"
                    elif selected_range is not None:
                        start, end = selected_range
                        length = end - start + 1
                        status = 206
                        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
                        headers["Content-Length"] = str(length)

            async def static_send(message):
                if (
                    message["type"] == "http.response.start"
                    and self.cache_token is not None
                    and message["status"] in {200, 304}
                    and scope["method"] in {"GET", "HEAD"}
                ):
                    message[STATIC_CACHE_MARKER_KEY] = StaticCacheMarker(
                        self.cache_token,
                        path,
                        CacheTier.NO_STORE
                        if snapshot is not None
                        and snapshot.release_format == REPORTS_V2
                        and name
                        in {
                            "word-reports/catalog.json",
                            "word-reports/flow-index.json",
                            "word-reports/topics.json",
                        }
                        else cache_tier(path, self.immutable_assets),
                    )
                await send(message)

            async def chunks():
                os.lseek(fd, start, os.SEEK_SET)
                remaining = length
                while remaining:
                    chunk = os.read(fd, min(CHUNK_SIZE, remaining))
                    if not chunk:
                        raise OSError("sealed representation truncated")
                    remaining -= len(chunk)
                    yield chunk

            if scope["method"] == "HEAD" or status in {304, 416}:
                response = Response(status_code=status, headers=headers)
            else:
                response = StreamingResponse(chunks(), status_code=status, headers=headers)
            await response(scope, receive, static_send)
        finally:
            for fd in descriptors:
                os.close(fd)
            if snapshot is not None:
                snapshot.release()
            elif root is not None:
                root.close()
