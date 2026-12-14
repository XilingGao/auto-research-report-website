"""Offline material confirmation and transaction-scoped consumption gates.

No source prose is copied. Call the two confirmation primitives with the active
capability from writer_transaction, alongside the future tool/run mutation.
They neither charge usage nor assert that a material was consumed.
"""

import hashlib
import hmac
import json
import re
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import get_ident
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError

from ..agent_storage.user_kb_store import SourceArchivedError, SourceDeletedError
from ..project_evidence.resolver import fail
from ..project_evidence.store import ProjectEvidenceStore, canonical
from ..research.errors import ResearchError
from ..research_contracts import (
    CreateMaterialManifest,
    MaterialManifestView,
    MaterialReceipt,
    MaterialSelection,
    ProjectEvidenceItem,
    ResearchRunMaterialManifest,
    compute_manifest_digest,
)
from .nature_skill_prompts import EXCERPT_BYTES, MATERIAL_BYTES, clip_utf8

UNSUPPORTED = "engine_materials_unsupported"


@dataclass(frozen=True, slots=True)
class _WriterLease:
    db: sqlite3.Connection
    control: sqlite3.Connection
    owner: str
    authz_version: int
    auth_session_hash: str
    thread_id: int


@dataclass(frozen=True, eq=False, slots=True)
class ManifestWriterContext:
    """Identity-based capability, usable only while its issuer holds both writers.

    Connections are exposed for business writes in the same transaction. Copying
    or constructing a handle does not register it with the issuing service.
    """

    _service: "MaterialManifestStore"
    _lease: _WriterLease

    @property
    def db(self):
        return self._lease.db

    @property
    def control(self):
        return self._lease.control

    @property
    def active(self):
        return self._service._writer_active(self)


def conflict(reason):
    return HTTPException(
        409,
        detail={
            "code": "manifest_rebuild_required",
            "message": "材料或权限已更新，请重建确认卡。",
            "reason": reason,
            "rebuildRequired": True,
        },
    )


def revoke_manifests(db, sources):
    """Content-free replacement, called by the existing privacy/retention hooks."""
    if (
        not sources
        or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='agent_research_dependencies'"
        ).fetchone()
    ):
        return
    identities = [
        row[0]
        for row in db.execute(
            "SELECT DISTINCT m.manifest_id FROM agent_material_manifests m "
            "JOIN agent_research_dependencies d ON d.target_id=m.manifest_id "
            "AND d.target_kind='manifest' WHERE d.source_key IN (SELECT value FROM json_each(?))",
            (canonical(sorted(sources)),),
        ).fetchall()
    ]
    revoke_manifest_records(db, identities, reason="source_unavailable")


def revoke_manifest_records(db, manifest_ids, *, reason, excluded_evidence_ids=(), now=None):
    """Shared no-content revocation representation, inside the caller's writer."""
    for identity in manifest_ids:
        _revoke(db, identity, reason, excluded_evidence_ids=excluded_evidence_ids, now=now)


def _revoke(db, identity, reason, *, excluded_evidence_ids=(), now=None):
    # Erase the query too: a user may have typed private prose in it. Keep only
    # content-free receipts and confirmation key metadata for replay protection.
    row = db.execute(
        "SELECT body_json FROM agent_material_manifests WHERE manifest_id=?", (identity,)
    ).fetchone()
    body = json.loads(row[0])
    receipts = [
        dict(
            evidenceId=evidence_id,
            status="not_sent",
            reason=reason,
            consumedDigest=None,
            consumerStage=None,
        )
        for evidence_id in dict.fromkeys(
            item["evidenceId"] for item in [*body.get("materials", []), *body.get("receipts", [])]
        )
        if evidence_id not in excluded_evidence_ids
    ]
    clean = {"materials": [], "receipts": receipts, "invalidationReason": reason}
    if "_preview" in body:
        clean["_preview"] = {"revoked": True}
    if "_confirmation" in body:
        clean["_confirmation"] = body["_confirmation"]
    db.execute(
        "UPDATE agent_material_manifests SET state='revoked',body_json=? WHERE manifest_id=?",
        (canonical(clean), identity),
    )
    from .run_revocation import revoke_runs

    revoke_runs(
        db,
        [
            row[0]
            for row in db.execute(
                "SELECT run_id FROM agent_skill_runs WHERE manifest_id=?", (identity,)
            )
        ],
        reason=reason,
        now=now,
    )


def _size(parts):
    return sum(len(x["text"].encode()) for x in parts)


def _whole_file(material):
    return (
        material.sourceKey.startswith("local_file:")
        and material.locator.locationId is None
        and material.locator.page is None
    )


_SECTION = re.compile(
    r"^(?:§?\d+(?:\.\d+)*\s+)?(?:abstract|introduction|goodput|design|algorithm|"
    r"evaluation|experiment\w*|results|ablation|discussion|limitations?|conclusion|table\s+\d+)\b"
    r"|^(?:摘要|引言|算法|实验|消融|讨论|局限|结论|表\s*\d+)",
    re.I,
)


_METADATA = re.compile(
    r"^(?:copyright|proceedings of|isbn|issn|doi|open access|this paper is included|"
    r"department of|university of|published by|all rights reserved|authors?|affiliations?|"
    r"usenix|acm|ieee|presented at|submitted to|conference|workshop|title)\b"
    r"|^(?:©|标题|作者|单位|机构|会议|日期|出版|版权)",
    re.I,
)
# A bare B is ambiguous in model titles (Llama 7B, OPT-175B). Accept an
# explicit byte unit or a prefixed unit instead. Match only, never rewrite text.
_MEASUREMENT = re.compile(
    r"\d\s*(?:%|％|×|毫秒|微秒|纳秒|秒|百分比|[千兆吉太]?字节|"
    r"(?:x|ms|μs|us|ns|sec|s|[kmgt]b|[kmgt]?bps|hz|qps|tps|"
    r"(?:milli|micro|nano)?seconds?|percent|(?:kilo|mega|giga|tera)?bytes?|"
    r"(?:tokens?|requests?)(?:\s+per\s+|\s*/\s*)(?:seconds?|s))\b)",
    re.I,
)
# Unitless readings need a metric label, so dates and bibliographic numbers
# such as "Year: 2024" cannot establish body evidence.
_METRIC_VALUE = re.compile(
    r"(?:\b(?:latency|throughput|goodput|accuracy|loss|runtime|speedup|p\d{1,3}|"
    r"ttft|tpot|qps|tps)|延迟|时延|吞吐量?|百分比|准确率|耗时)"
    r"\s*[:：=]\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?![\d.]|b\b)",
    re.I,
)
_TECHNICAL = re.compile(
    r"[\w)]\s*(?:[=≈≤≥∝]|->)\s*\S"
    r"|\b(?:observed|measured|compared|reduced|increased|decreased|outperformed|"
    r"we (?:use|test|find|show|propose|evaluate|measure|compare|train|sample|run)|"
    r"(?:results?|experiments?) (?:show|confirm|indicate)|"
    r"(?:latency|throughput|accuracy|loss|runtime) (?:fell|rose|dropped|improved|increased))\b"
    r"|^(?:methods?|experiments?|results?|evaluation|abstract)\s*[:：—]\s*\S"
    r"|(?:实验表明|实测|测得|我们|采用|使用|降低|提高|提升|下降|增加|减少|结果显示|验证了|翻倍|减半|优于|小于|大于|显著|保持不变)",
    re.I,
)


def _has_body(text):
    """Recognize evidence independently of page length or section headings."""
    clean = re.sub(r"https?://\S+|(?<!\S)\S+@\S+", "", text, flags=re.I)
    for line in map(str.strip, clean.splitlines()):
        if not line or _METADATA.match(line):
            continue
        if _MEASUREMENT.search(line) or _METRIC_VALUE.search(line) or _TECHNICAL.search(line):
            return True
        if re.search(r"university|institute of|conference on|大学|研究院|学院", line, re.I):
            continue
        if re.search(r"[\u4e00-\u9fff]", line) and re.search(r"[。！？；]", line):
            return True
        # A title (even one beginning with "Goodput") or a list of names
        # does not establish prose. Look for a sentence or connected text.
        words = re.findall(r"[a-zA-Z]+", line)
        lowercase = sum(w.islower() for w in words)
        if len(line) >= 160 and (len(words) < 4 or lowercase > len(words) // 2):
            return True
        if (
            len(words) >= 4
            and lowercase >= max(3, len(words) / 2)
            and (re.search(r"[.!?](?:\s|$)", line) or len(words) >= 12)
        ):
            return True
    return False


_REFERENCE_HEADING = re.compile(r"(?:\d+\.?\s+)?(?:references|bibliography|参考文献)[:：]?", re.I)
_REFERENCE_ENTRY = re.compile(r"^\s*\[\d+\]\s*", re.M)
_PUBLICATION = re.compile(
    r"\b(?:19|20)\d{2}\b|et al\.|proceedings of|in proc\.|arxiv:|doi:|https?://", re.I
)
_VENUE = re.compile(
    r"et al\.|proceedings of|in proc\.|arxiv:|doi:|\b(?:conference|symposium|workshop|"
    r"journal|transactions|usenix|acm|ieee|neurips|icml|iclr|osdi|sosp)\b|\d+\(\d+\):",
    re.I,
)
_RELATED_WORK = re.compile(
    r"^ *(?:\d+(?:\.\d+)*\.?\s*)?(?:(?:background and )?related works?|相关工作)[:：]?\s*$",
    re.I | re.M,
)
_BODY_MARKER = re.compile(
    r"\bwe (?:present|propose|use|evaluate|measure|compare|study|show|find|observe)\b|"
    r"^(?:\d+(?:\.\d+)*\s+)?(?:methods?|experiments?|results?|discussion|appendix|table \d+)\b|"
    r"我们|实验结果|本文提出|附录|表\s*\d+",
    re.I,
)


def _reference_page(lines):
    """Require bibliographic structure, not ordinary inline citations."""
    blocks = [text.strip() for _, text in lines]
    heading = any(_REFERENCE_HEADING.fullmatch(t) for t in blocks[:2])
    entries = _REFERENCE_ENTRY.split("\n".join(blocks))[1:]
    if not heading:
        if len(entries) < 3 or len(entries) * 3 < len(blocks):
            return False
        # A publication may span several extractor blocks. Count distinct
        # numbered records, never several signals from the same citation.
        if (
            sum(
                bool(re.search(r"\b(?:19|20)\d{2}\b", entry) and _VENUE.search(entry))
                for entry in entries
            )
            < 2
        ):
            return False
    for text in blocks:
        # Citation URLs can themselves contain numbers, % escapes and "=".
        clean = re.sub(r"https?://\S+", "", text, flags=re.I)
        if (
            _RELATED_WORK.search(clean)
            or _BODY_MARKER.search(clean)
            or _METRIC_VALUE.search(clean)
            or _TECHNICAL.search(clean)
            # A title can quote a percentage in a reference ending in a publication year.
            or (_MEASUREMENT.search(clean) and not re.search(r",\s*(?:19|20)\d{2}\.?$", clean))
        ):
            return False
    signals = sum(len(_PUBLICATION.findall(t)) for t in blocks)
    return signals >= max(1, len(entries) // 3) and (bool(entries) or heading and signals >= 2)


def _sample_pages(numbers, slots):
    if slots <= 0:
        return []
    if len(numbers) <= slots:
        return numbers
    if slots == 1:
        return [numbers[len(numbers) // 2]]
    return [numbers[round(i * (len(numbers) - 1) / (slots - 1))] for i in range(slots)]


def _page_blocks(material, rows, budget, slots, page_count):
    """One contiguous window per sampled page, with inclusive source anchors."""
    pages = {}
    for location, page, text in rows:
        if page is not None and isinstance(text, str) and text.strip():
            pages.setdefault(page, []).append((location, text))
    numbers = sorted(pages)
    if not numbers or slots <= 0:
        return []
    body_pages = {}
    for page, lines in pages.items():
        for index, (_, line) in enumerate(lines):
            if _has_body(line):
                body_pages[page] = index
                break
    if not body_pages:
        return []
    references = {p for p in numbers if page_count > 1 and _reference_page(pages[p])}
    # Keep an all-reference selection readable. Otherwise allocate to core pages
    # first, even when the slot limit requires sampling a subset of the pages.
    if not body_pages.keys() - references:
        references.clear()
    numbers = _sample_pages([p for p in numbers if p not in references], slots)
    if body_pages.keys().isdisjoint(numbers):
        numbers[-1] = min(body_pages.keys() - references)
    blocks = _pack_pages(material, pages, numbers, budget, body_pages)
    if not any(_has_body(x["text"]) for x in blocks):
        return []
    remaining = budget - sum(len(x["text"].encode()) for x in blocks)
    # Row alignment can leave a few bytes even on a saturated document.
    # Admit complete short pages or a useful sample of a long bibliography.
    minimum = {p: min(1024, len("\n".join(t for _, t in pages[p]).encode())) for p in references}
    candidates = sorted(p for p in references if minimum[p] <= remaining)
    sampled = _sample_pages(candidates, slots - len(blocks))
    # Reduce the sample before dividing a small remainder into heading-only scraps.
    while sum(minimum[p] for p in sampled) > remaining:
        sampled = _sample_pages(candidates, len(sampled) - 1)
    blocks.extend(_pack_pages(material, pages, sampled, remaining, body_pages, bibliography=True))
    if len(blocks) < page_count:
        for block in blocks:
            block["truncated"] = True
    return sorted(blocks, key=lambda x: x["page"])


def _pack_pages(material, pages, numbers, budget, body_pages, *, bibliography=False):
    blocks = []
    # Give short pages their actual size first and redistribute unused space.
    limits = {}
    for page in numbers:
        text = "\n".join(t for _, t in pages[page])
        cap = EXCERPT_BYTES if page in body_pages or bibliography else 256
        limits[page] = min(cap, len(text.encode()))
    order = sorted(numbers, key=limits.get)
    for i, page in enumerate(order):
        left = len(order) - i
        limit = min(limits[page], budget // left)
        lines = pages[page]
        start = 0
        if limits[page] > limit or limits[page] == EXCERPT_BYTES:
            # Prefer a section or table over the tail of the previous section.
            start = next((j for j, (_, t) in enumerate(lines) if _SECTION.match(t.strip())), 0)
            # Extractors often place numeric rows before a table caption.
            # Keep early discussion paragraphs ahead of a later section break.
            if any(
                re.search(r"\bscenarios?\.|\d(?:\.\d+)?%|\b(?:req/s|tokens/s)\b", t, re.I)
                for _, t in lines[:start]
            ):
                start = 0
            size = len("\n".join(t for _, t in lines[start:]).encode())
            while start and size < limit:
                previous = len(lines[start - 1][1].encode()) + 1
                if size + previous > limit:
                    break
                size += previous
                start -= 1
        pieces = []
        used = 0
        for _, line in lines[start:]:
            size = len(line.encode()) + int(bool(pieces))
            if used + size > limit:
                break
            pieces.append(line)
            used += size
        end = start + max(0, len(pieces) - 1)
        text = "\n".join(pieces) if pieces else clip_utf8(lines[start][1], limit)
        if not bibliography and page in body_pages and not _has_body(text):
            # A heading can fit while the first substantive paragraph does not.
            start = end = body_pages[page]
            text = clip_utf8(lines[start][1], limit)
        if not text.strip():
            continue
        budget -= len(text.encode())
        blocks.append(
            dict(
                evidenceId=material.evidenceId,
                page=page,
                locationId=lines[start][0],
                endLocationId=lines[end][0],
                parseVersion=material.locator.parseVersion,
                truncated=bool(
                    start or end < len(lines) - 1 or (start == end and text != lines[start][1])
                ),
                text=text,
            )
        )
    return blocks


class MaterialManifestStore(ProjectEvidenceStore):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.__writers: dict[ManifestWriterContext, _WriterLease] = {}

    def _writer_active(self, writer):
        return (
            type(writer) is ManifestWriterContext
            and writer._service is self
            and self.__writers.get(writer) is writer._lease
        )

    @staticmethod
    def _database_matches(db, expected):
        databases = db.execute("PRAGMA database_list").fetchall()
        main = [row[2] for row in databases if row[1] == "main"]
        return (
            len(main) == 1
            and bool(main[0])
            and all(row[1] in {"main", "temp"} for row in databases)
            and Path(main[0]).resolve(strict=True) == Path(expected).resolve(strict=True)
        )

    def _writer(self, writer, owner):
        if not self._writer_active(writer):
            raise ValueError("an active service-issued manifest writer context is required")
        lease = self.__writers[writer]
        if lease.owner != owner or lease.thread_id != get_ident():
            raise ValueError("manifest writer context owner or thread mismatch")
        try:
            if (
                not lease.db.in_transaction
                or not lease.control.in_transaction
                or lease.db.execute("PRAGMA query_only").fetchone()[0]
                or lease.control.execute("PRAGMA query_only").fetchone()[0]
                or not self._database_matches(
                    lease.db, self.kb.data_dir / "private-agents" / owner / "agent_kb.sqlite3"
                )
                or not self._database_matches(lease.control, self.control.database_path)
                or lease.db.execute(
                    "SELECT owner_user_id FROM agent_kb_meta WHERE singleton=1"
                ).fetchone()[0]
                != owner
            ):
                raise ValueError("manifest writer transaction or database mismatch")
        except (sqlite3.Error, OSError) as error:
            raise ValueError("manifest writer transaction is unavailable") from error
        return lease

    @contextmanager
    def writer_transaction(self, *, owner, authz_version, auth_session_hash):
        """Own the control writer and the outermost BEGIN IMMEDIATE owner writer.

        An existing KB transaction is rejected, since a nested savepoint cannot
        prove that the enclosing transaction acquired a write lock. The order
        matches the runtime ledger: control first, then the owner KB.
        """
        with self.control.transaction() as control, self.kb.connection(owner) as connection:
            if connection.in_transaction:
                raise ValueError("an outermost owner writer transaction is required")
            with self.kb.transaction(owner) as db:
                lease = _WriterLease(
                    db, control, owner, authz_version, auth_session_hash, get_ident()
                )
                writer = ManifestWriterContext(self, lease)
                self.__writers[writer] = lease

                def keep_transaction(action, *_):
                    # A caller may write business rows, but cannot commit/restart
                    # the issued transaction and keep using the same capability.
                    return (
                        sqlite3.SQLITE_DENY
                        if action == sqlite3.SQLITE_TRANSACTION
                        else sqlite3.SQLITE_OK
                    )

                try:
                    self._writer(writer, owner)
                    if not isinstance(auth_session_hash, str) or not auth_session_hash:
                        raise fail(401, "unauthenticated")
                    if type(authz_version) is not int or authz_version < 1:
                        raise fail(401, "authz_stale")
                    self.ledger.authorize(
                        owner,
                        authz_version,
                        write=True,
                        auth_session_hash=auth_session_hash,
                        db=control,
                    )
                    db.set_authorizer(keep_transaction)
                    control.set_authorizer(keep_transaction)
                    yield writer
                    self._writer(writer, owner)
                finally:
                    self.__writers.pop(writer, None)
                    db.set_authorizer(None)
                    control.set_authorizer(None)

    def _session_project(self, db, session, project):
        try:
            row = self.kb._session(db, session)
        except (ValueError, SourceDeletedError):
            raise fail(404, "not_found") from None
        if row["study_id"] != project:
            raise fail(404, "not_found")

    def _material(self, owner, project, db, control, selection):
        row = db.execute(
            "SELECT * FROM agent_project_evidence WHERE evidence_id=? AND study_id=?",
            (selection.evidenceId, project),
        ).fetchone()
        if row is None:
            raise fail(404, "not_found")
        item = ProjectEvidenceItem.model_validate_json(row["projection_json"])
        if (
            item.pinnedRevision != selection.pinnedRevision
            or row["pinned_revision"] != item.pinnedRevision
            or item.sourceKey != row["source_key"]
            or item.id != row["evidence_id"]
            or item.revision != row["revision"]
            or item.projectId != project
        ):
            raise conflict("source_revision_changed")
        projection = self.resolver.resolve(
            owner, project, db, control, item.sourceKey, item.pinnedRevision, item.locator
        )
        if projection.kind != item.kind or projection.locator != item.locator:
            raise conflict("source_revision_changed")
        if (
            item.kind in {"local_file", "report_excerpt"}
            and selection.expectedUse != "private_context"
        ):
            raise fail(422, "private_material_requires_private_context")
        source = db.execute(
            "SELECT * FROM kb_sources WHERE source_key=?", (item.sourceKey,)
        ).fetchone()
        fingerprint = {
            "pin": item.model_dump(mode="json"),
            "sourceVersion": source["source_version"],
        }
        if item.kind == "local_file":
            file = db.execute(
                "SELECT sha256,parse_version FROM local_files WHERE file_id=?",
                (source["source_id"],),
            ).fetchone()
            if file["parse_version"] != item.pinnedRevision:
                raise conflict("source_revision_changed")
            fingerprint["fileDigest"] = file["sha256"]
        digest = hashlib.sha256(canonical(fingerprint).encode()).hexdigest()
        return MaterialSelection(
            evidenceId=item.id,
            sourceKey=item.sourceKey,
            pinnedRevision=item.pinnedRevision,
            locator=item.locator,
            contentDigest=digest,
            selected=True,
            expectedUse=selection.expectedUse,
            exclusionReason=None,
        )

    @staticmethod
    def _view(row, manifest=None):
        body = json.loads(row["body_json"])
        receipts = (
            manifest.receipts
            if manifest
            else [MaterialReceipt.model_validate(value) for value in body.get("receipts", [])]
        )
        return MaterialManifestView(
            id=row["manifest_id"],
            projectId=row["study_id"],
            sessionId=row["session_id"],
            revision=row["revision"],
            state=row["state"],
            manifest=manifest,
            receipts=receipts,
            unsupported=[item for item in receipts if item.reason == UNSUPPORTED],
            canConfirm=row["state"] == "draft" and manifest is not None,
            invalidationReason=body.get("invalidationReason") if manifest is None else None,
        )

    @staticmethod
    def _row(db, identity):
        row = db.execute(
            "SELECT * FROM agent_material_manifests WHERE manifest_id=?", (identity,)
        ).fetchone()
        if row is None:
            raise fail(404, "not_found")
        return row

    def _valid(self, row, db, control, owner, epoch):
        if row["state"] == "revoked":
            raise conflict("manifest_revoked")
        try:
            body = json.loads(row["body_json"])
            body.pop("_confirmation", None)
            body.pop("_preview", None)
            manifest = ResearchRunMaterialManifest.model_validate(body)
            if (
                manifest.ownerId != owner
                or manifest.projectId != row["study_id"]
                or manifest.sessionId != row["session_id"]
                or manifest.id != row["manifest_id"]
                or manifest.authzVersion != epoch
                or row["authz_version"] != epoch
                or manifest.revision != row["revision"]
                or not hmac.compare_digest(manifest.digest, row["digest"])
                or not hmac.compare_digest(compute_manifest_digest(manifest), row["digest"])
            ):
                raise conflict("manifest_changed")
            expected_sources = set()
            for material in manifest.materials:
                current = self._material(owner, manifest.projectId, db, control, material)
                # Exclusion is an engine capability, not an authorization input.
                current.exclusionReason = material.exclusionReason
                if current != material:
                    raise conflict("source_revision_changed")
                expected_sources.add(material.sourceKey)
            dependencies = {
                r[0]
                for r in db.execute(
                    "SELECT source_key FROM agent_research_dependencies WHERE target_kind='manifest' "
                    "AND target_id=? AND target_revision=?",
                    (manifest.id, manifest.revision),
                )
            }
            if dependencies != expected_sources:
                raise conflict("dependencies_changed")
            fresh = self._row(db, manifest.id)
            if any(
                fresh[key] != row[key]
                for key in ("state", "digest", "revision", "authz_version", "body_json")
            ):
                raise conflict("manifest_changed")
            return manifest
        except (
            ValidationError,
            ValueError,
            ResearchError,
            SourceDeletedError,
            SourceArchivedError,
        ):
            raise conflict("source_unavailable") from None
        except HTTPException as error:
            if error.status_code in {404, 409, 422}:
                raise conflict(error.detail.get("reason", "source_unavailable")) from None
            raise

    def create(self, request, member, session, body: CreateMaterialManifest):
        owner, epoch, session_hash = self._context(request, member, body.projectId, write=True)
        if len({item.evidenceId for item in body.selections}) != len(body.selections):
            raise fail(422, "duplicate_evidence")
        with self.kb.transaction(owner) as db, self.control.connection() as control:
            self._authorize(control, owner, epoch, session_hash, body.projectId, write=True)
            self._session_project(db, session, body.projectId)
            return self._create(db, control, owner, epoch, session_hash, session, body)

    def _create(self, db, control, owner, epoch, session_hash, session, body, *, identity=None):
        materials, receipts = [], []
        for selection in body.selections:
            material = self._material(owner, body.projectId, db, control, selection)
            reason = (
                UNSUPPORTED
                if body.mode == "deep_research" and material.expectedUse == "private_context"
                else "local_consumption_pending"
                if material.expectedUse == "private_context"
                else "public_lookup_pending"
            )
            material.exclusionReason = UNSUPPORTED if reason == UNSUPPORTED else None
            materials.append(material)
            receipts.append(
                MaterialReceipt(
                    evidenceId=material.evidenceId,
                    status="not_sent",
                    reason=reason,
                    consumedDigest=None,
                    consumerStage="local_skill" if body.mode == "local_skill" else None,
                )
            )
        manifest = ResearchRunMaterialManifest(
            schemaVersion=1,
            id=identity or str(uuid4()),
            ownerId=owner,
            projectId=body.projectId,
            sessionId=session,
            revision=1,
            authzVersion=epoch,
            query=body.query,
            days=body.days,
            mode=body.mode,
            digest="0" * 64,
            materials=sorted(materials, key=lambda m: m.evidenceId),
            receipts=sorted(receipts, key=lambda r: r.evidenceId),
        )
        if manifest.mode == "local_skill" and any(_whole_file(m) for m in materials):
            preview = self._excerpts(db, manifest)
            by_id = {r.evidenceId: r for r in manifest.receipts}
            for material in manifest.materials:
                if not _whole_file(material):
                    continue
                parts = [x for x in preview if x["evidenceId"] == material.evidenceId]
                receipt = by_id[material.evidenceId]
                if not parts:
                    receipt.reason = "未选入正文，可能只有封面、元数据或超出预算，请指定正文选段。"
                    continue
                size = _size(parts)
                pages = len({x["page"] for x in parts if x["page"] is not None})
                scope = f"覆盖 {pages} 页，" if pages else ""
                clipping = "有截断" if any(x["truncated"] for x in parts) else "仅限所列摘录"
                receipt.reason = f"仅限当前账号本项目。每阶段预计抽样，{scope}摘录 {size} UTF-8 字节，{clipping}，尚未发送。"
        manifest.digest = compute_manifest_digest(manifest)
        db.execute(
            "INSERT INTO agent_material_manifests VALUES(?,?,?,?,?,?,?,'draft',?)",
            (
                manifest.id,
                body.projectId,
                session,
                1,
                manifest.digest,
                epoch,
                manifest.model_dump_json(),
                self.clock(),
            ),
        )
        db.executemany(
            "INSERT OR IGNORE INTO agent_research_dependencies VALUES(?,'manifest',?,1)",
            [(item.sourceKey, manifest.id) for item in materials],
        )
        row = self._row(db, manifest.id)
        manifest = self._valid(row, db, control, owner, epoch)
        self._authorize(control, owner, epoch, session_hash, body.projectId, write=True)
        self.kb._bump(db)
        return self._view(row, manifest)

    def get(self, request, member, identity):
        owner, epoch, session_hash = self.authenticate(request, member)
        with self.kb.transaction(owner) as db, self.control.connection() as control:
            row = self._row(db, identity)
            self._authorize(control, owner, epoch, session_hash, row["study_id"])
            self._session_project(db, row["session_id"], row["study_id"])
            try:
                manifest = self._valid(row, db, control, owner, epoch)
            except HTTPException as error:
                if error.status_code != 409:
                    raise
                _revoke(db, identity, error.detail["reason"])
                manifest = None
            # Re-read after resolver callbacks/revocation replay before serializing.
            row = self._row(db, identity)
            if row["state"] == "revoked":
                manifest = None
            self._authorize(control, owner, epoch, session_hash, row["study_id"])
            return self._view(row, manifest)

    @staticmethod
    def _segments(db, material, project):
        loc = material.locator
        if material.sourceKey.startswith("local_file:"):
            return db.execute(
                "SELECT l.location_id,l.page_number,substr(n.body,1,?) "
                "FROM local_file_locations l JOIN kb_nodes n ON n.node_id=l.node_id "
                "WHERE l.file_id=? AND l.parse_version=? AND n.source_id=? "
                "AND n.retention_class='source_excerpt' "
                "AND (? IS NULL OR l.location_id=?) AND (? IS NULL OR l.page_number=?) "
                "ORDER BY l.ordinal,l.location_id",
                (
                    EXCERPT_BYTES + 1,
                    material.sourceKey[11:],
                    material.pinnedRevision,
                    material.sourceKey,
                    loc.locationId,
                    loc.locationId,
                    loc.page,
                    loc.page,
                ),
            )
        if material.sourceKey.startswith("report:") and loc.page is None:
            # Only direct, pinned report excerpts. Never substitute summaries or notes.
            return db.execute(
                "SELECT NULL,NULL,substr(n.body,1,?) FROM kb_nodes n "
                "JOIN kb_sources s ON s.source_key=n.source_id "
                "WHERE n.source_id=? AND s.source_version=? AND s.study_id=? "
                "AND n.retention_class='source_excerpt' AND (n.study_id IS NULL OR n.study_id=?) "
                "AND n.session_id IS NULL AND n.note_id IS NULL AND n.memory_id IS NULL "
                "AND (? IS NULL OR n.title=?) "
                "AND NOT EXISTS(SELECT 1 FROM agent_source_refs r WHERE r.target_type='node' "
                "AND r.target_id=n.node_id AND r.source_id!=n.source_id) ORDER BY n.id",
                (
                    EXCERPT_BYTES + 1,
                    material.sourceKey,
                    material.pinnedRevision,
                    project,
                    project,
                    loc.section,
                    loc.section,
                ),
            )
        return ()

    def _pack_source(self, db, project, materials, budget, slots):
        """Pack a single source within its share, preserving each pin's scope."""
        parts = []
        for m in sorted(materials, key=_whole_file):
            if not budget or not slots:
                break
            if _whole_file(m):
                count = db.execute(
                    "SELECT count(*) FROM local_file_pages p JOIN local_files f ON f.file_id=p.file_id "
                    "WHERE p.file_id=? AND p.parse_version=? AND f.format='pdf'",
                    (m.sourceKey[11:], m.pinnedRevision),
                ).fetchone()[0]
                if count:
                    blocks = _page_blocks(m, self._segments(db, m, project), budget, slots, count)
                    parts.extend(blocks)
                    slots -= len(blocks)
                    budget -= _size(blocks)
                    continue
            for location, page, original in self._segments(db, m, project):
                if not budget or not slots or len(parts) >= 8:
                    break
                if not isinstance(original, str):
                    continue
                text = clip_utf8(original, min(EXCERPT_BYTES, budget))
                if not text.strip():
                    continue
                parts.append(
                    dict(
                        evidenceId=m.evidenceId,
                        locationId=location,
                        page=page,
                        parseVersion=m.locator.parseVersion,
                        truncated=text != original,
                        text=text,
                    )
                )
                slots -= 1
                budget -= len(text.encode())
        return parts

    def _excerpts(self, db, manifest):
        """Use identical deterministic allocation at preview, confirmation and admission."""
        remaining, slots = MATERIAL_BYTES, 24
        excerpts, groups = [], {}
        for m in manifest.materials:
            if not m.selected or m.exclusionReason is not None:
                continue
            if m.locator.locationId is not None:
                exact = self._pack_source(db, manifest.projectId, [m], remaining, slots)
                excerpts.extend(exact)
                remaining -= _size(exact)
                slots -= len(exact)
            elif m.sourceKey.startswith(("local_file:", "report:")):
                groups.setdefault(m.sourceKey, []).append(m)

        # Reserve both dimensions before allowing any one source to grow.
        shares = {}
        for key, materials in groups.items():
            if not slots or not remaining:
                break
            left = min(slots, len(groups) - len(shares))
            parts = self._pack_source(
                db, manifest.projectId, materials, remaining // left, slots // left
            )
            shares[key] = parts
            remaining -= _size(parts)
            slots -= len(parts)
        # A short source can leave bytes unused even when all slots are taken.
        # Repack earlier sources without borrowing another source's reservation.
        if len(shares) > 1:
            for key, parts in shares.items():
                if not remaining and not slots:
                    break
                available = remaining + _size(parts)
                capacity = slots + len(parts)
                expanded = self._pack_source(
                    db, manifest.projectId, groups[key], available, capacity
                )
                if expanded:
                    remaining = available - _size(expanded)
                    slots = capacity - len(expanded)
                    shares[key] = expanded
        for parts in shares.values():
            excerpts.extend(parts)
        return excerpts

    def _gate(
        self,
        manifest_id,
        expected_digest,
        expected_revision,
        *,
        writer,
        owner,
    ):
        lease = self._writer(writer, owner)
        db, control = lease.db, lease.control
        authz_version, auth_session_hash = lease.authz_version, lease.auth_session_hash
        row = self._row(db, manifest_id)
        self._authorize(
            control, owner, authz_version, auth_session_hash, row["study_id"], write=True
        )
        self._session_project(db, row["session_id"], row["study_id"])
        body = json.loads(row["body_json"])
        preview = body.get("_preview")
        if preview and row["state"] == "draft":
            from .library_preview import FileRequest, _check_file

            for material in body.get("materials", []):
                if material["sourceKey"].startswith("local_file:"):
                    file = FileRequest(
                        fileId=material["sourceKey"][11:],
                        parseVersion=material["pinnedRevision"],
                        locationId=material["locator"]["locationId"],
                    )
                    try:
                        _check_file(self, writer, owner, row["session_id"], row["study_id"], file)
                    except HTTPException as error:
                        if error.status_code == 404:
                            raise fail(409, "source_revoked") from None
                        raise
        try:
            manifest = self._valid(row, db, control, owner, authz_version)
        except HTTPException as error:
            if not preview or error.status_code != 409:
                raise
            if error.detail.get("reason") in {
                "source_unavailable",
                "manifest_revoked",
                "dependencies_changed",
            }:
                raise fail(409, "source_revoked") from None
            raise fail(409, "version_conflict") from None
        if preview and row["state"] == "draft":
            from .library_preview import verify_preview

            verify_preview(self, db, manifest, preview)
        self._authorize(
            control, owner, authz_version, auth_session_hash, row["study_id"], write=True
        )
        self._writer(writer, owner)
        if (
            expected_digest != manifest.digest
            or type(expected_revision) is not int
            or expected_revision != manifest.revision
        ):
            if preview:
                raise fail(409, "version_conflict")
            raise conflict("confirmation_changed")
        return row, manifest

    @staticmethod
    def _request_key_used(db, key):
        return any(
            row["request_key"] == key
            or key in json.loads(row["checkpoint_json"]).get("resumeKeys", {})
            for row in db.execute("SELECT request_key,checkpoint_json FROM agent_skill_runs")
        )

    @staticmethod
    def _check_confirmation_key(db, key, manifest_id=None, *, confirmation=None, epoch=None):
        previous = db.execute(
            "SELECT manifest_id,json_extract(body_json,'$._confirmation') FROM agent_material_manifests "
            "WHERE json_extract(body_json,'$._confirmation.requestKey')=?",
            (key,),
        ).fetchone()
        if previous is None:
            return
        # A standalone confirmation binds the key even before a run exists.
        if previous[0] != manifest_id or (
            confirmation is not None
            and json.loads(previous[1])
            != dict(
                requestKey=key,
                digest=confirmation.expectedDigest,
                revision=confirmation.expectedRevision,
                authzVersion=epoch,
            )
        ):
            raise fail(409, "request_key_conflict")

    def confirm_for_session(self, actor, session, manifest_id, body):
        owner, epoch, session_hash = actor
        with self.writer_transaction(
            owner=owner, authz_version=epoch, auth_session_hash=session_hash
        ) as writer:
            if self._row(writer.db, manifest_id)["session_id"] != session:
                raise fail(404, "not_found")
            self._check_confirmation_key(
                writer.db, body.requestKey, manifest_id, confirmation=body, epoch=epoch
            )
            if (
                self._request_key_used(writer.db, body.requestKey)
                and not writer.db.execute(
                    "SELECT 1 FROM agent_skill_runs WHERE request_key=? AND manifest_id=?",
                    (body.requestKey, manifest_id),
                ).fetchone()
            ):
                raise fail(409, "request_key_conflict")
            return self._confirm_explicit(manifest_id, body, writer=writer, owner=owner)

    def _confirm_explicit(self, manifest_id, body, *, writer, owner, starting=False):
        gate = (manifest_id, body.expectedDigest, body.expectedRevision)
        _, manifest = self._gate(*gate, writer=writer, owner=owner)
        if starting and manifest.mode != "local_skill":
            raise fail(409, "local_skill_manifest_required")
        if manifest.mode == "local_skill" and not self._excerpts(writer.db, manifest):
            raise fail(422, "no_readable_material")
        return self.confirm_manifest(*gate, body.requestKey, writer=writer, owner=owner)

    def confirm_manifest(
        self, manifest_id, expected_digest, expected_revision, request_key, *, writer, owner
    ):
        """CAS + durable owner-wide request-key binding; no billing side effects."""
        if (
            not isinstance(request_key, str)
            or not 1 <= len(request_key) <= 128
            or any(not 33 <= ord(char) <= 126 for char in request_key)
        ):
            raise fail(422, "invalid_request_key")
        row, manifest = self._gate(
            manifest_id, expected_digest, expected_revision, writer=writer, owner=owner
        )
        lease = self._writer(writer, owner)
        db = lease.db
        previous = db.execute(
            "SELECT manifest_id,body_json FROM agent_material_manifests "
            "WHERE json_extract(body_json,'$._confirmation.requestKey')=?",
            (request_key,),
        ).fetchone()
        binding = dict(
            requestKey=request_key,
            digest=expected_digest,
            revision=expected_revision,
            authzVersion=lease.authz_version,
        )
        if previous is not None:
            if (
                previous["manifest_id"] != manifest_id
                or json.loads(previous["body_json"])["_confirmation"] != binding
            ):
                raise conflict("request_key_conflict")
            return self._view(row, manifest)
        if row["state"] != "draft":
            raise conflict("already_confirmed")
        body = manifest.model_dump(mode="json") | {"_confirmation": binding}
        if preview := json.loads(row["body_json"]).get("_preview"):
            body["_preview"] = preview
        db.execute(
            "UPDATE agent_material_manifests SET state='confirmed',body_json=? WHERE manifest_id=?",
            (canonical(body), manifest_id),
        )
        self.kb._bump(db)
        return self._view(self._row(db, manifest_id), manifest)

    def verify_manifest_before_consume(
        self, manifest_id, expected_digest, expected_revision, *, writer, owner
    ):
        """Second gate immediately before consumption; returns fixed authorized scope.

        Only selected materials without exclusionReason are eligible. The caller
        must keep reads/run creation in this transaction and record real receipts
        after successful use. A successful gate is not a consumption receipt.
        """
        row, manifest = self._gate(
            manifest_id, expected_digest, expected_revision, writer=writer, owner=owner
        )
        if row["state"] != "confirmed":
            raise conflict("confirmation_required")
        return self._view(row, manifest)
