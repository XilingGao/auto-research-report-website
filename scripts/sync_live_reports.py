#!/usr/bin/env python3
"""Publish validated, immutable live reports; never execute repository content.

ACTIVE replacement is the commit point. A durable pending-publication record
repairs bookkeeping after a crash at that point; it never rolls back a visible
publication. Git, state and locks remain outside the read-only reports mount.
The two test-only flags permit local repositories and Windows development;
production mutation requires Linux root and a dedicated unprivileged Git user.
"""

import argparse
import errno
import gzip
import hashlib
import json
import math
import os
import queue
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from research_workbench.report_release import (
    MAX_FILE_BYTES,
    MAX_FILES,
    MAX_JSON_BYTES,
    MAX_TOTAL_BYTES,
    REPORTS_MANIFEST,
    REPORTS_V1,
    REPORTS_V2,
    ReleaseValidationError,
    SafeDirectory,
    is_immutable_report_path,
    is_public_report_path,
    read_active,
    safe_relative_path,
    strict_json_loads,
    validate_snapshot,
    validate_snapshot_retention,
)

REPO_URL = "https://github.com/intellistream/auto-research-report-website.git"
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
COMPRESSIBLE = {".json", ".html", ".md", ".tex", ".bib"}
NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
DIRECTORY = getattr(os, "O_DIRECTORY", 0)
CHUNK = 65536
PRIVATE_DIR_MODE = 0o700 if os.name == "posix" else 0o755
STAGES = {
    "setup",
    "state",
    "lock",
    "git",
    "history_rewrite",
    "extract",
    "validation",
    "seal",
    "publish",
    "bookkeeping",
    "gc",
    "rollback",
    "resume",
    "confirm_app_baseline",
}
HOT_PREFIXES = (b"public/word-reports/", b"public/feedback-pages/")
ACTIVATION_RETRY_SECONDS = 30.0
HEALTHZ_MAX_BYTES = 65536


class SyncError(ValueError):
    """Fixed, non-sensitive diagnostic code; never include raw subprocess errors."""


def require(condition, code):
    if not condition:
        raise SyncError(code)


def curl_healthz(url, *, timeout):
    """Keep body/status separate and bound both pipes, including on Windows."""
    binary = (
        "/usr/bin/curl"
        if os.name == "posix" and Path("/usr/bin/curl").is_file()
        else shutil.which("curl")
    )
    require(
        binary
        and Path(binary).is_absolute()
        and Path(binary).is_file()
        and os.access(binary, os.X_OK),
        "healthz_curl_unavailable",
    )
    # An allowlist also removes mixed-case proxies, curl config, CA overrides,
    # credential helpers and TLS key logging. Windows needs its system paths.
    env = {"LANG": "C", "LC_ALL": "C"}
    if os.name == "nt":
        env.update(
            (key, value)
            for key, value in os.environ.items()
            if key.upper() in {"SYSTEMROOT", "WINDIR", "SYSTEMDRIVE"}
        )
    argv = [
        binary,
        "-q",
        "-sS",
        "--noproxy",
        "*",
        "--proto",
        "=http,https",
        "--max-redirs",
        "0",
        "--globoff",
        "--connect-timeout",
        str(timeout),
        "--max-time",
        str(timeout),
        "--write-out",
        "%{stderr}%{http_code}",
        "--",
        url,
    ]
    deadline = time.monotonic() + timeout
    try:
        with subprocess.Popen(
            argv,
            shell=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        ) as process:
            completed = queue.Queue(maxsize=2)
            readers = []

            def read_pipe(name, stream, limit):
                raw = bytearray()
                error = None
                try:
                    while len(raw) <= limit:
                        part = stream.read1(min(4096, limit + 1 - len(raw)))
                        if not part:
                            break
                        raw.extend(part)
                    if len(raw) > limit:
                        error = (
                            "healthz_response_too_large"
                            if name == "body"
                            else "healthz_curl_stderr_limit"
                        )
                except OSError:
                    error = "healthz_curl_io"
                completed.put((name, raw, error))

            try:
                for name, stream, limit in (
                    ("body", process.stdout, HEALTHZ_MAX_BYTES),
                    ("status", process.stderr, 4096),
                ):
                    reader = threading.Thread(
                        target=read_pipe,
                        args=(name, stream, limit),
                        name="healthz-curl-" + name,
                    )
                    reader.start()
                    readers.append(reader)
                output = {}
                for _ in readers:
                    name, raw, error = completed.get(
                        timeout=max(0, deadline - time.monotonic())
                    )
                    require(error is None, error)
                    output[name] = raw
                code = process.wait(timeout=max(0, deadline - time.monotonic()))
                require(code != 28, "healthz_curl_timeout")
                require(code == 0, f"healthz_curl_exit_{code}")
                status = output["status"]
                require(
                    re.fullmatch(rb"[0-9]{3}", status), "healthz_curl_status_invalid"
                )
                require(status == b"200", "healthz_http_" + status.decode("ascii"))
                return output["body"]
            finally:
                # Killing closes curl's pipe ends, so readers can always join.
                # Popen's context then closes our handles on every exit path.
                try:
                    if process.poll() is None:
                        process.kill()
                finally:
                    process.wait()
                    for reader in readers:
                        reader.join()
    except (queue.Empty, subprocess.TimeoutExpired):
        raise SyncError("healthz_curl_timeout") from None
    except OSError:
        raise SyncError("healthz_curl_io") from None


def request_healthz(url, transport, *, timeout):
    """One strict JSON contract for baseline confirmation and activation probes."""
    if transport == "curl":
        raw = curl_healthz(url, timeout=timeout)
    else:
        require(transport == "urllib", "healthz_transport_invalid")

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None

        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect()
        )
        try:
            with opener.open(url, timeout=timeout) as response:
                require(response.status == 200, f"healthz_http_{response.status}")
                raw = response.read(HEALTHZ_MAX_BYTES + 1)
        except urllib.error.HTTPError as error:
            error.close()
            raise SyncError(f"healthz_http_{error.code}") from None
        except (OSError, urllib.error.URLError):
            raise SyncError("healthz_request_failed") from None
    require(len(raw) <= HEALTHZ_MAX_BYTES, "healthz_response_too_large")
    data = strict_json_loads(raw)
    require(type(data) is dict, "healthz_object_required")
    return data


def utc_now():
    # Microseconds also distinguish separate publications within one second.
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="microseconds")
        .replace("+00:00", "Z")
    )


def json_bytes(value):
    return (json.dumps(value, indent=2, allow_nan=False) + "\n").encode("utf-8")


def digest(raw):
    return {"sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)}


def safe_path(path):
    path = Path(path)
    require(path.is_absolute() and ".." not in path.parts, "unsafe_path")
    # Windows junctions are reparse points, not necessarily symlinks.
    for item in (path, *path.parents):
        if os.path.lexists(item):
            info = item.lstat()
            require(
                not stat.S_ISLNK(info.st_mode)
                and not getattr(info, "st_file_attributes", 0)
                & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0),
                "unsafe_path",
            )
    return path


def fsync_dir(path):
    if os.name != "posix":
        return  # Test-only Windows mode has no directory fsync API.
    with SafeDirectory(path) as directory:
        os.fsync(directory.fd)


def write_new(path, raw, mode=0o600):
    fd = os.open(
        path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW | getattr(os, "O_BINARY", 0),
        mode,
    )
    with os.fdopen(fd, "wb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())


def atomic_json(directory, name, value):
    temporary = directory / ("." + name + ".tmp." + secrets.token_hex(8))
    try:
        write_new(temporary, json_bytes(value))
        os.replace(temporary, directory / name)
        fsync_dir(directory)
    finally:
        temporary.unlink(missing_ok=True)


def remove_tree(path):
    """Only for owned staging trees; reject links rather than chmod their targets."""
    safe_path(path)
    if not path.exists():
        return
    with SafeDirectory(path) as root:
        root.inventory()  # Reject all special files/links before chmod or deletion.
    for directory, dirs, files in os.walk(path, followlinks=False):
        os.chmod(directory, 0o700)
        if os.name != "posix":
            for name in files:
                os.chmod(Path(directory) / name, 0o600)
    shutil.rmtree(path)


def default_state():
    return dict(
        version=2,
        last_poll_success_timestamp=None,
        last_poll_success_at=None,
        last_activation_success_timestamp=None,
        last_activation_success_at=None,
        upstream_commit=None,
        active_source_commit=None,
        active_snapshot_id=None,
        active_reports_tree_oid=None,
        last_accepted_commit=None,
        pending_app_release=False,
        pending_app_changed_files_count=0,
        paused=False,
        pause_reason=None,
        paused_at=None,
        rollback_target=None,
        allow_non_fast_forward_once=False,
        resume_acknowledged_at=None,
        sync_failure_total={},
        sync_duration_seconds=None,
        snapshot_bytes=0,
        snapshot_count=0,
        live_active_pointer=None,
        activation_verified=False,
        pending_publication=None,
        active_feedback_tree_oid=None,
        active_format=None,
        app_baseline_commit=None,
        app_baseline_confirmed_at=None,
        app_baseline_receipt_sha256=None,
        app_baseline_checked_head=None,
    )


def validate_state(value):
    # Migrate an exact legacy schema only; never drop pending, pause or journal fields.
    if type(value) is dict and value.get("version") == 1:
        require(type(value["version"]) is int, "state_schema")
        additions = {
            "active_feedback_tree_oid",
            "active_format",
            "app_baseline_commit",
            "app_baseline_confirmed_at",
            "app_baseline_receipt_sha256",
            "app_baseline_checked_head",
        }
        require(set(value) == set(default_state()) - additions, "state_schema")
        value = {**default_state(), **value, "version": 2}
        if value["pending_publication"] is not None:
            require(type(value["pending_publication"]) is dict, "state_schema")
            value["pending_publication"] = {
                **value["pending_publication"],
                "feedback_tree_oid": None,
                "format": REPORTS_V1,
            }
    template = default_state()
    require(type(value) is dict and set(value) == set(template), "state_schema")
    require(type(value["version"]) is int and value["version"] == 2, "state_schema")
    require(value["active_format"] in (None, REPORTS_V1, REPORTS_V2), "state_schema")
    for key in (
        "pending_app_release",
        "paused",
        "allow_non_fast_forward_once",
        "activation_verified",
    ):
        require(type(value[key]) is bool, "state_schema")
    for key in ("pending_app_changed_files_count", "snapshot_bytes", "snapshot_count"):
        require(type(value[key]) is int and 0 <= value[key] < 2**63, "state_schema")
    for key in (
        "last_poll_success_timestamp",
        "last_activation_success_timestamp",
        "sync_duration_seconds",
    ):
        item = value[key]
        require(
            item is None
            or (type(item) in (float, int) and math.isfinite(item) and item >= 0),
            "state_schema",
        )
    for key in (
        "last_poll_success_at",
        "last_activation_success_at",
        "paused_at",
        "resume_acknowledged_at",
        "app_baseline_confirmed_at",
    ):
        item = value[key]
        if item is not None:
            require(type(item) is str and len(item) <= 40, "state_schema")
            try:
                parsed = datetime.fromisoformat(item.replace("Z", "+00:00"))
                require(
                    parsed.utcoffset() is not None
                    and parsed.utcoffset().total_seconds() == 0,
                    "state_schema",
                )
            except ValueError:
                raise SyncError("state_schema") from None
    for key in (
        "upstream_commit",
        "active_source_commit",
        "active_reports_tree_oid",
        "last_accepted_commit",
        "active_feedback_tree_oid",
        "app_baseline_commit",
        "app_baseline_checked_head",
    ):
        require(
            value[key] is None
            or (type(value[key]) is str and HEX40.fullmatch(value[key])),
            "state_schema",
        )
    for key in (
        "active_snapshot_id",
        "rollback_target",
        "live_active_pointer",
        "app_baseline_receipt_sha256",
    ):
        require(
            value[key] is None
            or (type(value[key]) is str and HEX64.fullmatch(value[key])),
            "state_schema",
        )
    require(
        value["pause_reason"] in (None, "non_fast_forward", "rollback"), "state_schema"
    )
    require(value["paused"] == (value["pause_reason"] is not None), "state_schema")
    failures = value["sync_failure_total"]
    require(type(failures) is dict and set(failures) <= STAGES, "state_schema")
    require(
        all(type(v) is int and 0 <= v < 2**63 for v in failures.values()),
        "state_schema",
    )
    pending = value["pending_publication"]
    if pending is not None:
        require(
            type(pending) is dict
            and set(pending)
            == {
                "snapshot_id",
                "previous_id",
                "source_commit",
                "tree_oid",
                "feedback_tree_oid",
                "format",
                "rollback",
                "timestamp",
                "at",
            },
            "state_schema",
        )
        for key in ("snapshot_id", "previous_id"):
            require(
                (key == "previous_id" and pending[key] is None)
                or (type(pending[key]) is str and HEX64.fullmatch(pending[key])),
                "state_schema",
            )
        require(
            type(pending["source_commit"]) is str
            and HEX40.fullmatch(pending["source_commit"]),
            "state_schema",
        )
        require(
            pending["tree_oid"] is None
            or (
                type(pending["tree_oid"]) is str
                and HEX40.fullmatch(pending["tree_oid"])
            ),
            "state_schema",
        )
        require(
            pending["feedback_tree_oid"] is None
            or (
                type(pending["feedback_tree_oid"]) is str
                and HEX40.fullmatch(pending["feedback_tree_oid"])
            ),
            "state_schema",
        )
        require(pending["format"] in (REPORTS_V1, REPORTS_V2), "state_schema")
        require(
            type(pending["rollback"]) is bool
            and type(pending["timestamp"]) in (float, int)
            and math.isfinite(pending["timestamp"])
            and pending["timestamp"] >= 0
            and type(pending["at"]) is str
            and len(pending["at"]) <= 40,
            "state_schema",
        )
        try:
            parsed = datetime.fromisoformat(pending["at"].replace("Z", "+00:00"))
            require(
                parsed.utcoffset() is not None
                and parsed.utcoffset().total_seconds() == 0,
                "state_schema",
            )
        except ValueError:
            raise SyncError("state_schema") from None
    return value


def deterministic_gzip(raw):
    compressed = bytearray(gzip.compress(raw, compresslevel=9, mtime=0))
    require(
        len(compressed) >= 10 and compressed[:4] == b"\x1f\x8b\x08\x00", "gzip_header"
    )
    compressed[4:8] = b"\0" * 4
    compressed[9] = 0
    require(gzip.decompress(compressed) == raw, "gzip_roundtrip")
    return bytes(compressed)


class Git:
    def __init__(self, options, stop):
        self.options, self.stop = options, stop
        self.home = options.state_dir / "git"
        self.mirror = self.home / "website.git"
        self.binary = "/usr/bin/git" if os.name == "posix" else shutil.which("git")
        require(bool(self.binary), "git_unavailable")
        self.env = dict(
            PATH="/usr/bin:/bin",
            HOME=str(self.home),
            LANG="C.UTF-8",
            LC_ALL="C.UTF-8",
            GIT_TERMINAL_PROMPT="0",
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL="/dev/null",
            GIT_ALLOW_PROTOCOL="https:file" if options.allow_local_repo else "https",
            GIT_NO_REPLACE_OBJECTS="1",
        )
        if os.name == "nt":
            self.env["GIT_CONFIG_GLOBAL"] = "NUL"
            self.env["SYSTEMROOT"] = os.environ.get("SYSTEMROOT", r"C:\Windows")
        if options.proxy:
            self.env.update(
                {
                    k: options.proxy
                    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")
                }
            )
            self.env["NO_PROXY"] = "127.0.0.1,localhost"
        self.security = []
        for option in (
            "core.hooksPath=/dev/null",
            "core.symlinks=false",
            "core.fsmonitor=false",
            "submodule.recurse=false",
            "fetch.recurseSubmodules=false",
            "protocol.allow=never",
            "protocol.https.allow=always",
            "filter.lfs.process=",
            "filter.lfs.smudge=",
            "filter.lfs.clean=",
            "transfer.fsckObjects=true",
            "fetch.fsckObjects=true",
            "gc.auto=0",
            "credential.helper=",
            "credential.interactive=false",
        ):
            self.security += ["-c", option]
        if options.allow_local_repo:
            self.security += ["-c", "protocol.file.allow=always"]
        if os.name == "nt":
            self.security += ["-c", "core.longpaths=true"]

    def command(self, arguments):
        prefix = []
        if not self.options.no_privilege_drop:
            import pwd

            account = pwd.getpwnam(self.options.git_user)
            require(account.pw_uid != 0 and account.pw_gid != 0, "git_identity")
            prefix = [
                "/usr/bin/setpriv",
                f"--reuid={account.pw_uid}",
                f"--regid={account.pw_gid}",
                "--clear-groups",
                "--bounding-set=-all",
                "--inh-caps=-all",
                "--ambient-caps=-all",
                "--no-new-privs",
            ]
        return prefix + [self.binary, *self.security, *arguments]

    @contextmanager
    def process(self, arguments, *, batch=False):
        require(not self.stop.is_set(), "interrupted")
        process = subprocess.Popen(
            self.command(arguments),
            cwd=self.home,
            env=self.env,
            stdin=subprocess.PIPE if batch else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        expired = threading.Event()

        def timeout():
            expired.set()
            try:
                process.kill()
            except OSError:
                pass

        timer = threading.Timer(120, timeout)
        timer.daemon = True
        timer.start()
        try:
            yield process
            require(not expired.is_set(), "git_timeout")
        finally:
            if process.poll() is None:
                process.kill()
            process.wait()
            timer.cancel()
            timer.join()
            process.stdout.close()
            if process.stdin is not None:
                process.stdin.close()

    def run(self, *arguments, accepted=(0,), limit=1024 * 1024):
        with self.process(list(arguments)) as process:
            raw = process.stdout.read(limit + 1)
            require(len(raw) <= limit, "git_output_limit")
            code = process.wait()
            require(code in accepted, "git_failed")
            return raw, code

    def local(self, *arguments, **kwargs):
        return self.run("--git-dir", str(self.mirror), *arguments, **kwargs)

    def oid(self, expression):
        raw, _ = self.local("rev-parse", "--verify", expression, limit=64)
        value = raw.decode("ascii").strip()
        require(HEX40.fullmatch(value), "git_oid")
        return value

    def initialize(self):
        require(
            not os.path.lexists(self.mirror) or safe_path(self.mirror).is_dir(),
            "git_directory",
        )
        if not self.mirror.exists():
            self.run("init", "--bare", str(self.mirror))
        # The Git user can replace entries within git/. Root must never chmod
        # a pathname there after a separate lstat: pin the directory FD first.
        with SafeDirectory(self.mirror) as directory:
            info = (
                os.fstat(directory.fd)
                if directory.fd is not None
                else self.mirror.lstat()
            )
            if not self.options.no_privilege_drop:
                import pwd

                account = pwd.getpwnam(self.options.git_user)
                require(
                    (info.st_uid, info.st_gid) == (account.pw_uid, account.pw_gid),
                    "git_owner",
                )
            if directory.fd is not None:
                os.fchmod(directory.fd, 0o700)
            else:
                os.chmod(self.mirror, 0o700)

    def extract(self, commit, destination):
        raw, _ = self.local(
            "ls-tree",
            "-r",
            "-z",
            "--full-tree",
            commit,
            "--",
            "public/word-reports",
            "public/feedback-pages",
            limit=MAX_FILES * 4300,
        )
        require(not raw or raw.endswith(b"\0"), "git_tree")
        records = raw.split(b"\0")[:-1]
        require(0 < len(records) <= MAX_FILES, "file_count")
        entries = {}
        for record in records:
            metadata, path = record.split(b"\t", 1)
            mode, kind, oid = metadata.decode("ascii").split(" ")
            require(
                mode == "100644" and kind == "blob" and HEX40.fullmatch(oid),
                "git_entry",
            )
            name = path.decode("utf-8")
            require(path.startswith(HOT_PREFIXES), "git_path")
            logical = safe_relative_path(name.removeprefix("public/"))
            require(is_public_report_path(logical, feedback=True), "file_type")
            require(logical not in entries, "git_path")
            entries[logical] = oid
        files, total = {}, 0
        with self.process(
            ["--git-dir", str(self.mirror), "cat-file", "--batch"], batch=True
        ) as process:
            for name, oid in sorted(entries.items()):
                require(not self.stop.is_set(), "interrupted")
                process.stdin.write((oid + "\n").encode("ascii"))
                process.stdin.flush()
                header = process.stdout.readline(128)
                fields = header.rstrip(b"\n").split(b" ")
                require(
                    len(fields) == 3
                    and fields[:2] == [oid.encode(), b"blob"]
                    and fields[2].isdigit(),
                    "git_blob",
                )
                size = int(fields[2])
                total += size
                require(
                    size <= MAX_FILE_BYTES and total <= MAX_TOTAL_BYTES,
                    "snapshot_budget",
                )
                path = destination / name
                path.parent.mkdir(mode=PRIVATE_DIR_MODE, parents=True, exist_ok=True)
                fd = os.open(
                    path,
                    os.O_WRONLY
                    | os.O_CREAT
                    | os.O_EXCL
                    | NOFOLLOW
                    | getattr(os, "O_BINARY", 0),
                    0o600,
                )
                remaining, hashed, prefix = size, hashlib.sha256(), b""
                with os.fdopen(fd, "wb") as stream:
                    while remaining:
                        chunk = process.stdout.read(min(CHUNK, remaining))
                        require(bool(chunk), "git_blob_short")
                        if size < 512:
                            prefix += chunk
                        stream.write(chunk)
                        hashed.update(chunk)
                        remaining -= len(chunk)
                require(process.stdout.read(1) == b"\n", "git_blob_size")
                require(
                    not prefix.startswith(
                        b"version https://git-lfs.github.com/spec/v1\n"
                    ),
                    "lfs_pointer",
                )
                files[name] = {"sha256": hashed.hexdigest(), "size": size}
            process.stdin.close()
            require(process.wait() == 0, "git_failed")
        return files


class Publisher:
    def __init__(self, options, stop=None):
        self.options = options
        self.stop = stop or threading.Event()
        self.reports = safe_path(options.reports_dir)
        self.state_dir = safe_path(options.state_dir)
        require(
            not (
                self.reports == self.state_dir
                or self.reports in self.state_dir.parents
                or self.state_dir in self.reports.parents
            ),
            "overlapping_roots",
        )
        self.snapshots = self.reports / "snapshots"
        self.staging = self.reports / "staging"
        self.state = None
        self.stage = "setup"
        self.locked = False
        self.git = None
        self.gid = None
        self._activation_retry_id = None
        self._activation_retry_after = 0.0

    def directory(self, path, mode, uid=None, gid=None):
        safe_path(path)
        path.mkdir(
            mode=mode if os.name == "posix" else 0o755, parents=True, exist_ok=True
        )
        safe_path(path)
        require(path.is_dir(), "directory_required")
        if uid is not None:
            info = path.lstat()
            require(info.st_uid in (0, uid), "directory_owner")
            os.chown(path, uid, gid)
        os.chmod(path, mode)

    def prepare_state(self):
        if not self.options.no_privilege_drop:
            require(
                sys.platform == "linux" and os.geteuid() == 0, "linux_root_required"
            )
            import resource

            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
            # Ancestors are deployment prerequisites; never loosen their modes.
            for root in (self.state_dir, self.reports):
                for parent in root.parents:
                    if parent.exists():
                        info = parent.lstat()
                        require(
                            info.st_uid == 0 and not info.st_mode & 0o022,
                            "unprotected_ancestor",
                        )
        self.directory(
            self.state_dir,
            0o711,
            None if self.options.no_privilege_drop else 0,
            None if self.options.no_privilege_drop else 0,
        )

    def prepare_reports(self):
        if self.options.no_privilege_drop:
            uid, self.gid = None, None
        else:
            import grp

            uid, self.gid = 0, grp.getgrnam(self.options.api_group).gr_gid
            require(self.gid != 0, "api_group")
        self.directory(self.reports, 0o750, uid, self.gid)
        self.directory(self.snapshots, 0o750, uid, self.gid)
        self.directory(self.staging, 0o700, uid, None if uid is None else 0)
        require(
            self.snapshots.stat().st_dev == self.staging.stat().st_dev,
            "cross_filesystem",
        )

    def prepare_git(self):
        if self.git is None:
            uid = gid = None
            if not self.options.no_privilege_drop:
                import pwd

                account = pwd.getpwnam(self.options.git_user)
                uid, gid = account.pw_uid, account.pw_gid
                require(uid != 0 and gid != 0, "git_identity")
            self.directory(self.state_dir / "git", 0o700, uid, gid)
            self.git = Git(self.options, self.stop)
            self.git.initialize()
        return self.git

    @contextmanager
    def lock(self, timeout=0):
        self.prepare_state()
        fd = os.open(
            self.state_dir / "sync.lock", os.O_RDWR | os.O_CREAT | NOFOLLOW, 0o600
        )
        acquired = False
        try:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "lock_file")
            if os.name == "posix":
                require(
                    info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600,
                    "lock_file",
                )
            deadline = time.monotonic() + timeout
            while True:
                try:
                    if os.name == "posix":
                        import fcntl

                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    else:
                        require(self.options.no_privilege_drop, "linux_root_required")
                        import msvcrt

                        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    acquired = self.locked = True
                    break
                except OSError as error:
                    if error.errno not in (
                        errno.EACCES,
                        errno.EAGAIN,
                        errno.EWOULDBLOCK,
                    ):
                        raise
                    if time.monotonic() >= deadline:
                        raise SyncError("lock_busy") from None
                    require(not self.stop.wait(0.2), "interrupted")
            yield
        finally:
            self.locked = False
            if acquired and os.name != "posix":
                import msvcrt

                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            os.close(fd)

    def load_state(self):
        if not self.state_dir.exists():
            return default_state()
        with SafeDirectory(self.state_dir) as root:
            try:
                fd = root.open("state.json", limit=65536)
            except FileNotFoundError:
                return default_state()
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                require(info.st_nlink == 1, "state_file")
                if os.name == "posix":
                    require(
                        info.st_uid == os.geteuid()
                        and stat.S_IMODE(info.st_mode) == 0o600,
                        "state_file",
                    )
                return validate_state(strict_json_loads(stream.read(65537)))

    def save_state(self):
        require(self.locked, "lock_required")
        validate_state(self.state)
        atomic_json(self.state_dir, "state.json", self.state)

    def pointer(self):
        if not self.reports.exists():
            return None
        with SafeDirectory(self.reports) as root:
            try:
                root.stat("ACTIVE")
            except FileNotFoundError:
                return None
            return read_active(root)

    @contextmanager
    def active(self):
        snapshot_id = self.pointer()
        snapshot = None
        try:
            if snapshot_id is not None:
                snapshot = validate_snapshot(self.snapshots / snapshot_id, snapshot_id)
            yield snapshot
        finally:
            if snapshot is not None:
                snapshot.release()

    def note_poll(self):
        self.state["last_poll_success_timestamp"] = time.time()
        self.state["last_poll_success_at"] = utc_now()

    def fail(self, stage):
        counts = self.state["sync_failure_total"]
        counts[stage] = min(counts.get(stage, 0) + 1, 2**63 - 1)

    def snapshot_listing(self):
        entries = []
        if not self.snapshots.exists():
            return entries
        with SafeDirectory(self.snapshots) as snapshots:
            with os.scandir(
                snapshots.fd if snapshots.fd is not None else snapshots.path
            ) as listing:
                for item in listing:
                    info = item.stat(follow_symlinks=False)
                    if (
                        not HEX64.fullmatch(item.name)
                        or not stat.S_ISDIR(info.st_mode)
                        or getattr(info, "st_file_attributes", 0)
                        & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
                    ):
                        continue
                    created = info.st_mtime
                    try:
                        with snapshots.child(item.name) as root:
                            manifest = strict_json_loads(
                                root.read(REPORTS_MANIFEST, limit=MAX_JSON_BYTES)
                            )
                        date = datetime.fromisoformat(
                            manifest["createdAt"].replace("Z", "+00:00")
                        )
                        if (
                            date.utcoffset() is not None
                            and date.utcoffset().total_seconds() == 0
                        ):
                            created = date.timestamp()
                    except (
                        OSError,
                        ValueError,
                        KeyError,
                        TypeError,
                        AttributeError,
                        OverflowError,
                    ):
                        pass
                    entries.append((created, item.name))
        return sorted(entries, reverse=True)

    def metrics(self):
        entries = self.snapshot_listing()
        total = 0
        for _, snapshot_id in entries:
            with SafeDirectory(self.snapshots / snapshot_id) as root:
                total += sum(root.stat(name).st_size for name in root.inventory())
        return {
            "snapshot_count": len(entries),
            "snapshot_bytes": total,
            "live_active_pointer": self.pointer(),
        }

    def status(self):
        state = self.load_state()
        state.update(self.metrics())
        return {"status": "ok", **state}

    def gc(self):
        require(self.locked, "lock_required")
        active = self.pointer()
        entries = self.snapshot_listing()
        protected = {name for _, name in entries[: self.options.gc_keep_count]}
        result = dict(deleted=0, skipped_leased=0, kept=0)
        now = time.time()
        with SafeDirectory(self.snapshots) as snapshots:
            for created, name in entries:
                if (
                    name == active
                    or name in protected
                    or now - created < self.options.gc_min_age_seconds
                ):
                    continue
                # A real cross-process lease is mandatory for deletion. Windows
                # tests may publish, but cannot claim to exercise POSIX GC.
                if os.name != "posix":
                    continue
                import fcntl

                with snapshots.child(name) as root:
                    lease = root.open("LEASE", size=0)
                    try:
                        try:
                            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except OSError as error:
                            if error.errno not in (errno.EAGAIN, errno.EWOULDBLOCK):
                                raise
                            result["skipped_leased"] += 1
                            continue
                        root.inventory(snapshot_files=True)
                        if self.options.no_privilege_drop:
                            # Test-only unprivileged rename of a sealed directory;
                            # the exclusive lease proves there are no readers.
                            os.fchmod(root.fd, 0o700)
                        trash = self.staging / (
                            ".gc-" + name + "-" + secrets.token_hex(8)
                        )
                        os.rename(self.snapshots / name, trash)
                        fsync_dir(self.snapshots)
                        fsync_dir(self.staging)
                        remove_tree(trash)
                        fsync_dir(self.staging)
                        result["deleted"] += 1
                    finally:
                        os.close(lease)
        self.state.update(self.metrics())
        result["kept"] = self.state["snapshot_count"]
        return result

    @contextmanager
    def candidate_directory(self):
        path = self.staging / (
            "candidate-" + str(time.time_ns()) + "-" + secrets.token_hex(8)
        )
        path.mkdir(mode=PRIVATE_DIR_MODE)
        try:
            yield path
        finally:
            # After sealing, the staging path no longer exists. Never delete a
            # sealed snapshot, even if later pointer/bookkeeping operations fail.
            if path.exists():
                remove_tree(path)

    def build_manifest(self, directory, files, commit, *, retained=(), rollback=None):
        encodings = {}
        total = sum(v["size"] for v in files.values())
        require(
            len(files) + 3 <= MAX_FILES and total <= MAX_TOTAL_BYTES, "snapshot_budget"
        )
        with SafeDirectory(directory) as root:
            for name, metadata in sorted(files.items()):
                if (
                    PurePosixPath(name).suffix not in COMPRESSIBLE
                    or metadata["size"] < 512
                ):
                    continue
                raw = root.read(name, size=metadata["size"])
                compressed = deterministic_gzip(raw)
                if len(compressed) * 100 > len(raw) * 95:
                    continue
                total += len(compressed)
                require(
                    total <= MAX_TOTAL_BYTES
                    and len(files) + len(encodings) + 4 <= MAX_FILES,
                    "snapshot_budget",
                )
                path = "encoded/" + name + ".gz"
                output = directory / path
                output.parent.mkdir(mode=PRIVATE_DIR_MODE, parents=True, exist_ok=True)
                write_new(output, compressed)
                encodings[name] = dict(
                    identitySha256=metadata["sha256"],
                    identitySize=metadata["size"],
                    gzipPath=path,
                    gzipSha256=hashlib.sha256(compressed).hexdigest(),
                    gzipSize=len(compressed),
                )
        receipt = json_bytes(
            {"format": "research-workbench-encodings-v1", "files": encodings}
        )
        write_new(directory / "static-encodings.json", receipt)
        write_new(directory / "LEASE", b"")
        manifest = dict(
            format=REPORTS_V2,
            api="same-origin",
            base="/",
            mode="workbench",
            sourceRepository="intellistream/auto-research-report-website",
            sourceCommit=commit,
            createdAt=utc_now(),
            files=dict(sorted(files.items())),
            encodings=encodings,
            retainedFrom=sorted(set(retained)),
            rollbackOf=rollback,
            encodingsManifest={"path": "static-encodings.json", **digest(receipt)},
        )
        raw = json_bytes(manifest)
        require(total + len(receipt) + len(raw) <= MAX_TOTAL_BYTES, "snapshot_budget")
        write_new(directory / REPORTS_MANIFEST, raw)
        return hashlib.sha256(raw).hexdigest()

    def validate_candidate(self, directory, snapshot_id, previous, *, rollback=False):
        candidate = validate_snapshot(directory, snapshot_id)
        try:
            if previous is not None:
                catalogs = {}
                if not rollback:
                    catalogs = dict(
                        previous_catalog=strict_json_loads(
                            previous.root.read(
                                "word-reports/catalog.json", limit=MAX_JSON_BYTES
                            )
                        ),
                        candidate_catalog=strict_json_loads(
                            candidate.root.read(
                                "word-reports/catalog.json", limit=MAX_JSON_BYTES
                            )
                        ),
                    )
                validate_snapshot_retention(
                    dict(previous.files), dict(candidate.files), **catalogs
                )
        finally:
            candidate.release()

    def seal(self, directory, snapshot_id):
        destination = self.snapshots / snapshot_id
        require(not os.path.lexists(destination), "snapshot_exists")
        with SafeDirectory(directory) as root:
            files = root.inventory(reject_empty_dirs=True, snapshot_files=True)
            for name in sorted(files):
                fd = root.open(name)
                if os.name != "posix":
                    os.close(fd)
                    # Windows FlushFileBuffers requires a writable handle.
                    fd = os.open(directory / name, os.O_RDWR | os.O_BINARY)
                try:
                    os.fsync(fd)
                    if self.gid is not None:
                        os.fchown(fd, 0, self.gid)
                    if os.name == "posix":
                        os.fchmod(fd, 0o440)
                        os.fsync(fd)
                    else:
                        os.chmod(directory / name, 0o440)
                finally:
                    os.close(fd)
        for name, _, _ in os.walk(directory, topdown=False, followlinks=False):
            fsync_dir(name)
            if self.gid is not None:
                os.chown(name, 0, self.gid)
            # Unprivileged offline publishers need write permission on the moved
            # directory to update its '..' entry. Staging remains private, and
            # ACTIVE cannot reference this candidate until sealing is complete.
            if Path(name) != directory:
                os.chmod(name, 0o550)
            fsync_dir(name)
        os.rename(directory, destination)
        os.chmod(destination, 0o550)
        fsync_dir(destination)
        fsync_dir(self.snapshots)
        fsync_dir(self.staging)

    def replace_active(self, snapshot_id):
        temporary = ".ACTIVE.tmp." + str(os.getpid()) + "." + secrets.token_hex(8)
        with SafeDirectory(self.reports) as root:
            try:
                arguments = dict(dir_fd=root.fd) if root.fd is not None else {}
                path = temporary if root.fd is not None else self.reports / temporary
                fd = os.open(
                    path,
                    os.O_WRONLY
                    | os.O_CREAT
                    | os.O_EXCL
                    | NOFOLLOW
                    | getattr(os, "O_BINARY", 0),
                    0o640,
                    **arguments,
                )
                with os.fdopen(fd, "wb") as stream:
                    if self.gid is not None:
                        os.fchown(stream.fileno(), 0, self.gid)
                    if os.name == "posix":
                        os.fchmod(stream.fileno(), 0o640)
                    stream.write((snapshot_id + "\n").encode("ascii"))
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(self.reports / temporary, self.reports / "ACTIVE")
                fsync_dir(self.reports)
            finally:
                (self.reports / temporary).unlink(missing_ok=True)

    def finish_publication(self, pending):
        if not pending["rollback"]:
            self.prepare_git().local(
                "update-ref", "refs/workbench-sync/accepted", pending["source_commit"]
            )
            self.state["last_accepted_commit"] = pending["source_commit"]
            self.state["upstream_commit"] = pending["source_commit"]
            self.state["allow_non_fast_forward_once"] = False
            self.note_poll()
        self.state.update(
            active_snapshot_id=pending["snapshot_id"],
            active_source_commit=pending["source_commit"],
            active_reports_tree_oid=pending["tree_oid"],
            live_active_pointer=pending["snapshot_id"],
            active_feedback_tree_oid=pending["feedback_tree_oid"],
            active_format=pending["format"],
            last_activation_success_timestamp=pending["timestamp"],
            last_activation_success_at=pending["at"],
            activation_verified=False,
            pending_publication=None,
        )
        self.save_state()

    def recover_publication(self):
        pending = self.state["pending_publication"]
        if pending is None:
            return
        active = self.pointer()
        if active == pending["snapshot_id"]:
            snapshot = validate_snapshot(self.snapshots / active, active)
            try:
                require(
                    snapshot.source_commit == pending["source_commit"]
                    and snapshot.release_format == pending["format"],
                    "recovery_source",
                )
            finally:
                snapshot.release()
            self.finish_publication(pending)
            self.verify_activation()
        elif active == pending["previous_id"]:
            # The pointer was never committed. Retry from upstream next cycle.
            self.state["pending_publication"] = None
            self.save_state()
        else:
            raise SyncError("recovery_pointer")

    def clean_abandoned_staging(self):
        """A terminated writer cannot still own these names after we take flock."""
        require(self.locked, "lock_required")
        for path in self.staging.iterdir():
            if not re.fullmatch(
                r"(?:candidate-[0-9]+|\.gc-[0-9a-f]{64})-[0-9a-f]{16}", path.name
            ):
                continue
            info = path.lstat()
            require(stat.S_ISDIR(info.st_mode), "staging_entry")
            if not self.options.no_privilege_drop:
                require(info.st_uid == 0, "staging_owner")
            remove_tree(path)
        for path in self.reports.iterdir():
            if not re.fullmatch(r"\.ACTIVE\.tmp\.[0-9]+\.[0-9a-f]{16}", path.name):
                continue
            info = path.lstat()
            require(
                stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "pointer_temporary"
            )
            if not self.options.no_privilege_drop:
                require(info.st_uid == 0, "pointer_owner")
            path.unlink()
        fsync_dir(self.staging)
        fsync_dir(self.reports)

    def publish(
        self,
        directory,
        snapshot_id,
        commit,
        tree_oid,
        feedback_tree_oid=None,
        *,
        rollback=False,
    ):
        require(not self.stop.is_set(), "interrupted")
        self.stage = "seal"
        self.seal(directory, snapshot_id)
        self.stage = "publish"
        pending = dict(
            snapshot_id=snapshot_id,
            previous_id=self.pointer(),
            source_commit=commit,
            tree_oid=tree_oid,
            feedback_tree_oid=feedback_tree_oid,
            format=REPORTS_V2,
            rollback=rollback,
            timestamp=time.time(),
            at=utc_now(),
        )
        self.state["pending_publication"] = pending
        self.save_state()  # Durable intent BEFORE replacing the pointer.
        self.replace_active(snapshot_id)
        self.stage = "bookkeeping"
        self.finish_publication(pending)

    def verify_activation(self):
        snapshot_id = self.state["active_snapshot_id"]
        if (
            not self.options.healthz_url
            or snapshot_id is None
            or self.state["activation_verified"]
        ):
            return
        now = time.monotonic()
        if (
            self._activation_retry_id == snapshot_id
            and now < self._activation_retry_after
        ):
            return
        # Bound retries within a long-running publisher. A new process may probe
        # immediately after recovery; a new snapshot always gets its own probe.
        self._activation_retry_id = snapshot_id
        self._activation_retry_after = now + ACTIVATION_RETRY_SECONDS

        for attempt in range(3):
            try:
                data = request_healthz(
                    self.options.healthz_url, self.options.healthz_transport, timeout=2
                )
                live = data.get("liveReports", {})
                if (
                    isinstance(live, dict)
                    and live.get("activeSnapshotId") == snapshot_id
                    and live.get("degraded") is False
                ):
                    self.state["activation_verified"] = True
                    return
            except Exception:
                pass
            if self.stop.wait(0.2):
                break

    def fetch_head(self):
        git = self.prepare_git()
        ref = "refs/heads/" + self.options.branch
        git.local(
            "fetch",
            "--no-tags",
            "--prune",
            self.options.repo_url,
            "+" + ref + ":refs/workbench-sync/candidate",
        )
        return git, git.oid("refs/workbench-sync/candidate^{commit}")

    @staticmethod
    def app_change_count(git, baseline, commit):
        # Count both sides of a rename; its destination alone can hide an app
        # deletion when a file is moved into one of the hot content trees.
        changed, _ = git.local(
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            "-z",
            baseline,
            commit,
            "--",
            limit=MAX_FILES * 4300,
        )
        return sum(
            not path.startswith(HOT_PREFIXES) for path in changed.split(b"\0") if path
        )

    def confirm_app_baseline(self, commit):
        """Explicit operator action: verify sealed deployed web AND running API.

        Never infer an application deployment from a static snapshot or Git HEAD.
        The URL must point at the currently serving instance (not a candidate).
        """
        from research_workbench.web import WorkbenchStaticFiles

        require(type(commit) is str and HEX40.fullmatch(commit), "app_commit")
        require(
            self.options.deployed_web_dir is not None and self.options.healthz_url,
            "deployment_evidence_required",
        )
        directory = safe_path(self.options.deployed_web_dir)
        static = WorkbenchStaticFiles(directory)
        require(static.source_commit == commit, "deployed_receipt_commit")

        health = request_healthz(
            self.options.healthz_url, self.options.healthz_transport, timeout=5
        )
        require(
            type(health) is dict
            and health.get("status") == "ok"
            and health.get("service") == "private-research-workbench"
            and health.get("webSourceCommit") == commit,
            "deployed_health_commit",
        )
        require(health.get("backendSourceCommit") == commit, "deployed_backend_commit")
        if not self.options.no_privilege_drop:
            from research_workbench.build_provenance import read_build_commit

            require(read_build_commit() == commit, "sync_wheel_commit")
        git, head = self.fetch_head()
        require(git.oid(commit + "^{commit}") == commit, "app_commit")
        _, code = git.local(
            "merge-base", "--is-ancestor", commit, head, accepted=(0, 1, 128)
        )
        require(
            code == 0 and self.app_change_count(git, commit, head) == 0,
            "unreleased_app_changes",
        )
        with SafeDirectory(directory) as root:
            receipt_hash = hashlib.sha256(
                root.read("workbench-release.json", limit=MAX_JSON_BYTES)
            ).hexdigest()
        self.state.update(
            app_baseline_commit=commit,
            app_baseline_checked_head=head,
            app_baseline_confirmed_at=utc_now(),
            app_baseline_receipt_sha256=receipt_hash,
            pending_app_release=False,
            pending_app_changed_files_count=0,
        )
        self.save_state()
        return {
            "status": "app_baseline_confirmed",
            "deployed_commit": commit,
            "checked_head": head,
        }

    def cycle(self):
        if self.state["paused"]:
            return {"status": "paused", "pause_reason": self.state["pause_reason"]}
        self.stage = "git"
        # One fetch, then only immutable object IDs from this same commit.
        git, commit = self.fetch_head()
        accepted = self.state["last_accepted_commit"]
        self.state["upstream_commit"] = commit
        with self.active() as previous:
            valid_active = (
                previous is not None
                and previous.snapshot_id == self.state["active_snapshot_id"]
                and previous.source_commit == self.state["active_source_commit"]
            )
            if accepted is not None and commit != accepted:
                _, code = git.local(
                    "merge-base",
                    "--is-ancestor",
                    accepted,
                    commit,
                    accepted=(0, 1, 128),
                )
                if code != 0 and not self.state["allow_non_fast_forward_once"]:
                    self.state.update(
                        paused=True,
                        pause_reason="non_fast_forward",
                        paused_at=utc_now(),
                    )
                    self.fail("history_rewrite")
                    self.save_state()
                    return {
                        "status": "paused_non_fast_forward",
                        "pause_reason": "non_fast_forward",
                    }
            baseline = self.state["app_baseline_commit"] or accepted
            count = (
                MAX_FILES
                if baseline is None
                else self.app_change_count(git, baseline, commit)
            )
            if count:
                self.state.update(
                    pending_app_release=True,
                    pending_app_changed_files_count=min(count, MAX_FILES),
                )
                self.note_poll()
                self.save_state()
                return {"status": "waiting_app_release", "pending_app_release": True}
            trees = []
            for folder in ("word-reports", "feedback-pages"):
                tree = git.oid(commit + ":public/" + folder)
                kind, _ = git.local("cat-file", "-t", tree, limit=16)
                require(kind == b"tree\n", "reports_tree")
                trees.append(tree)
            tree, feedback_tree = trees
            if (
                valid_active
                and previous.release_format == REPORTS_V2
                and self.state["active_format"] == REPORTS_V2
                and self.state["active_reports_tree_oid"] == tree
                and self.state["active_feedback_tree_oid"] == feedback_tree
            ):
                git.local("update-ref", "refs/workbench-sync/accepted", commit)
                self.state.update(
                    last_accepted_commit=commit, allow_non_fast_forward_once=False
                )
                self.note_poll()
                self.verify_activation()
                return {"status": "noop"}
            with self.candidate_directory() as directory:
                self.stage = "extract"
                files = git.extract(commit, directory)
                self.stage = "validation"
                snapshot_id = self.build_manifest(directory, files, commit)
                self.validate_candidate(directory, snapshot_id, previous)
                self.publish(directory, snapshot_id, commit, tree, feedback_tree)
        self.verify_activation()
        return {"status": "published"}

    def rollback(self, target_id):
        require(HEX64.fullmatch(target_id), "snapshot_id")
        self.stage = "rollback"
        with ExitStack() as stack:
            target = validate_snapshot(self.snapshots / target_id, target_id)
            stack.callback(target.release)
            # Persistence precedes EVERY possible pointer update or data copy.
            self.state.update(
                paused=True,
                pause_reason="rollback",
                paused_at=utc_now(),
                rollback_target=target_id,
                allow_non_fast_forward_once=False,
            )
            self.save_state()
            previous = stack.enter_context(self.active())
            sources = {target_id: target}
            if previous is not None:
                sources[previous.snapshot_id] = previous
            for _, name in self.snapshot_listing():
                if name in sources:
                    continue
                try:
                    snapshot = validate_snapshot(self.snapshots / name, name)
                except ReleaseValidationError:
                    continue  # Only a proven contract violation can be omitted.
                # Unknown I/O failures must abort: this archive may own unique URLs.
                sources[name] = snapshot
                stack.callback(snapshot.release)
            selection = {
                name: (dict(metadata), target)
                for name, metadata in target.files.items()
                if not is_immutable_report_path(name)
            }
            retained = set()
            for source_id, snapshot in sorted(sources.items()):
                for name, metadata in snapshot.files.items():
                    if not is_immutable_report_path(name):
                        continue
                    retained.add(source_id)
                    if name in selection:
                        require(selection[name][0] == metadata, "immutable_conflict")
                    else:
                        selection[name] = (dict(metadata), snapshot)
            require(
                len(selection) <= MAX_FILES
                and sum(m["size"] for m, _ in selection.values()) <= MAX_TOTAL_BYTES,
                "snapshot_budget",
            )
            with self.candidate_directory() as directory:
                files = {}
                for name, (metadata, snapshot) in sorted(selection.items()):
                    require(not self.stop.is_set(), "interrupted")
                    path = directory / name
                    path.parent.mkdir(
                        mode=PRIVATE_DIR_MODE, parents=True, exist_ok=True
                    )
                    raw = snapshot.root.read(name, size=metadata["size"])
                    require(digest(raw) == metadata, "file_hash")
                    write_new(path, raw)
                    files[name] = metadata
                snapshot_id = self.build_manifest(
                    directory,
                    files,
                    target.source_commit,
                    retained=retained,
                    rollback=target_id,
                )
                self.validate_candidate(directory, snapshot_id, previous, rollback=True)
                self.publish(
                    directory, snapshot_id, target.source_commit, None, rollback=True
                )
        self.verify_activation()
        return {"status": "rolled_back", "rollback_of": target_id}

    def resume(self):
        was_rewrite = (
            self.state["paused"] and self.state["pause_reason"] == "non_fast_forward"
        )
        self.state.update(
            paused=False,
            pause_reason=None,
            paused_at=None,
            rollback_target=None,
            resume_acknowledged_at=utc_now(),
        )
        if was_rewrite:
            self.state["allow_non_fast_forward_once"] = True
        return {"status": "resumed"}

    def execute(self, mode, target=None):
        started = time.monotonic()
        self.state = None
        try:
            self.stage = "lock"
            with self.lock(
                timeout=30
                if mode in ("rollback", "resume", "confirm_app_baseline")
                else 0
            ):
                try:
                    self.stage = "state"
                    self.state = self.load_state()
                    self.prepare_reports()
                    self.recover_publication()
                    self.clean_abandoned_staging()
                    self.stage = (
                        mode
                        if mode in ("rollback", "resume", "confirm_app_baseline")
                        else "git"
                    )
                    result = (
                        self.rollback(target)
                        if mode == "rollback"
                        else self.resume()
                        if mode == "resume"
                        else self.confirm_app_baseline(target)
                        if mode == "confirm_app_baseline"
                        else self.cycle()
                    )
                    if not result["status"].startswith("paused") and mode not in (
                        "resume",
                        "confirm_app_baseline",
                    ):
                        self.stage = "gc"
                        result["gc"] = self.gc()
                    self.state["sync_duration_seconds"] = time.monotonic() - started
                    self.save_state()
                    return {**self.state, **result}
                except Exception:
                    # Even failures after ACTIVE replacement retain the recovery
                    # journal. A subsequent locked operation completes bookkeeping.
                    if self.state is not None:
                        self.fail(self.stage)
                        self.state["sync_duration_seconds"] = time.monotonic() - started
                        try:
                            self.save_state()
                        except Exception:
                            pass  # Never replace the original failure with I/O details.
                    raise
        except Exception as error:
            # Do not echo arguments, paths, git output, JSON input or exceptions.
            reason = "operation_failed"
            if isinstance(error, ReleaseValidationError):
                reason = error.reason
            elif isinstance(error, SyncError):
                reason = str(error)
            return {"status": "error", "stage": self.stage, "reason": reason}


class SafeParser(argparse.ArgumentParser):
    def error(self, message):
        raise SyncError("arguments_invalid")


def parse_args(argv=None):
    parser = SafeParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--once", action="store_true")
    modes.add_argument("--poll-seconds", type=int)
    modes.add_argument("--rollback")
    modes.add_argument("--resume", action="store_true")
    modes.add_argument("--status", action="store_true")
    modes.add_argument("--confirm-app-baseline")
    parser.add_argument("--deployed-web-dir", type=Path)
    parser.add_argument(
        "--reports-dir", type=Path, default=Path("/root/workbench/live-reports")
    )
    parser.add_argument(
        "--state-dir", type=Path, default=Path("/root/workbench/report-sync")
    )
    parser.add_argument("--repo-url", default=REPO_URL)
    parser.add_argument("--branch", default="main")
    parser.add_argument("--proxy", default="http://127.0.0.1:18080")
    parser.add_argument("--git-user", default="workbenchsync")
    parser.add_argument("--api-group", default="workbenchapi")
    parser.add_argument(
        "--no-privilege-drop",
        action="store_true",
        help="test-only: skip identity changes",
    )
    parser.add_argument(
        "--allow-local-repo",
        action="store_true",
        help="test-only: permit local Git repositories",
    )
    parser.add_argument("--gc-keep-count", type=int, default=3)
    parser.add_argument("--gc-min-age-seconds", type=int, default=600)
    parser.add_argument("--healthz-url", default="")
    parser.add_argument(
        "--healthz-transport", choices=("urllib", "curl"), default="urllib"
    )
    options = parser.parse_args(argv)
    require(
        options.confirm_app_baseline is None
        or HEX40.fullmatch(options.confirm_app_baseline),
        "app_commit",
    )
    require(
        options.poll_seconds is None or 5 <= options.poll_seconds <= 86400,
        "poll_interval",
    )
    require(
        1 <= options.gc_keep_count < 2**31 and 0 <= options.gc_min_age_seconds < 2**63,
        "gc_options",
    )
    require(
        options.rollback is None or HEX64.fullmatch(options.rollback), "snapshot_id"
    )
    require(
        re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,200}", options.branch)
        and ".." not in options.branch
        and "@{" not in options.branch
        and not any(
            not p or p.startswith(".") or p.endswith((".", ".lock"))
            for p in options.branch.split("/")
        ),
        "branch",
    )
    if options.repo_url != REPO_URL:
        require(options.allow_local_repo, "repository_not_allowed")
        parsed = urllib.parse.urlsplit(options.repo_url)
        require(
            (
                parsed.scheme == "file"
                and not parsed.netloc
                and not parsed.query
                and not parsed.fragment
            )
            or Path(options.repo_url).is_absolute(),
            "local_repository_required",
        )
        require(not options.repo_url.startswith("-"), "repository_not_allowed")
    for value in (options.proxy, options.healthz_url):
        if value:
            url = urllib.parse.urlsplit(value)
            require(
                url.scheme in ("http", "https")
                and url.hostname
                and url.username is None
                and url.password is None
                and not url.fragment
                and not url.query
                and not any(ord(c) < 33 or ord(c) == 127 for c in value),
                "url_invalid",
            )
    return options


def emit(value, *, formatted=False):
    print(
        json.dumps(value, indent=2 if formatted else None, allow_nan=False), flush=True
    )


def main(argv=None):
    try:
        options = parse_args(argv)
        stop = threading.Event()
        publisher = Publisher(options, stop)
        if options.status:
            emit(publisher.status(), formatted=True)
            return 0
        old_handlers = {}
        try:
            for signum in (signal.SIGTERM, signal.SIGINT):
                old_handlers[signum] = signal.signal(signum, lambda *_: stop.set())
            failures = 0
            while not stop.is_set():
                result = publisher.execute(
                    "confirm_app_baseline"
                    if options.confirm_app_baseline
                    else "rollback"
                    if options.rollback
                    else "resume"
                    if options.resume
                    else "once",
                    options.confirm_app_baseline or options.rollback,
                )
                emit(result)
                status = result["status"]
                if options.poll_seconds is None:
                    return (
                        1
                        if status == "error"
                        else 2
                        if status.startswith("paused")
                        else 0
                    )
                failures = min(failures + 1, 16) if status == "error" else 0
                delay = (
                    min(options.poll_seconds, 5 * 2 ** (failures - 1))
                    if failures
                    else options.poll_seconds
                )
                deadline = time.monotonic() + delay
                # No singleton lock is held during this interruptible wait.
                while not stop.is_set() and time.monotonic() < deadline:
                    stop.wait(min(0.5, max(0, deadline - time.monotonic())))
            return 0
        finally:
            for signum, handler in old_handlers.items():
                signal.signal(signum, handler)
    except Exception:
        emit(
            {
                "status": "error",
                "stage": "setup",
                "reason": "configuration_or_status_invalid",
            }
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
