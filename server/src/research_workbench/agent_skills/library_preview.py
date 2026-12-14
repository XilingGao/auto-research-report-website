"""Resolve only explicit selections under one authorized owner writer."""

import hashlib
import json
from typing import Annotated
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from pydantic import Field

from ..agent_storage.user_kb_store import SourceArchivedError, SourceDeletedError
from ..local_files.policy import allowed
from ..project_evidence.resolver import fail
from ..project_evidence.store import AddEvidence, canonical
from ..research_contracts import (
    CreateMaterialManifest,
    EvidenceLocator,
    Id,
    ManifestSelectionInput,
    ProjectEvidenceItem,
    StrictContract,
)
from .workflow_specs import WORKFLOWS


class FileRequest(StrictContract):
    fileId: Id
    parseVersion: Id
    pages: Annotated[
        list[Annotated[list[int], Field(min_length=2, max_length=2)]], Field(max_length=1000)
    ] = Field(default_factory=list)
    locationId: Id | None = None


class PreviewRequest(StrictContract):
    projectId: Id
    query: Annotated[str, Field(min_length=1, max_length=20_000, pattern=r"\S")]
    files: Annotated[list[FileRequest], Field(max_length=100)]
    evidenceIds: Annotated[list[Id], Field(max_length=100)]
    requestKey: Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[!-~]+$")]


def digest(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def _new_session_selection(db, fid, session, project):
    key = "local_file:" + fid
    return db.execute(
        """SELECT 1 FROM local_file_bindings WHERE file_id=? AND scope='session' AND target_id=?
        AND NOT EXISTS (SELECT 1 FROM kb_tombstones WHERE source_type='local_study_binding' AND source_id=?)
        AND NOT EXISTS (SELECT 1 FROM local_file_uploads WHERE file_id=? AND
          json_extract(descriptor,'$[2]')='study' AND json_extract(descriptor,'$[3]')=?)
        AND NOT EXISTS (SELECT 1 FROM agent_project_evidence WHERE study_id=? AND source_key=?)
        AND NOT EXISTS (SELECT 1 FROM agent_research_dependencies WHERE source_key=?)""",
        (fid, session, f"{fid}:{project}", fid, project, project, key, key),
    ).fetchone()


def _check_file(store, writer, owner, session, project, file):
    db, control = writer.db, writer.control
    fid, version = file.fileId, file.parseVersion
    if not allowed(db, fid, session, control=control, owner=owner):
        raise fail(404, "not_found")
    bound = allowed(db, fid, study_id=project, control=control, owner=owner)
    if not bound and not _new_session_selection(db, fid, session, project):
        raise fail(404, "not_found")
    try:
        source, _ = store.kb._source(db, "local_file:" + fid, store.clock(), excerpt=True)
    except (ValueError, SourceDeletedError, SourceArchivedError):
        raise fail(404, "not_found") from None
    if (
        source["source_type"] != "local_file"
        or source["source_id"] != fid
        or source["state"] != "ready"
    ):
        raise fail(404, "not_found")
    row = db.execute(
        "SELECT coverage_json FROM local_files_read WHERE file_id=? AND parse_version=? AND deleted_at IS NULL",
        (fid, version),
    ).fetchone()
    if (
        not row
        or not db.execute(
            "SELECT 1 FROM local_file_versions WHERE file_id=? AND parse_version=?", (fid, version)
        ).fetchone()
    ):
        raise fail(409, "version_conflict") if bound else fail(404, "not_found")
    total = json.loads(row[0]).get("totalPages", 0)
    if file.pages and (total < 1 or file.pages != [[1, total]] or file.locationId):
        raise fail(422, "page_subset_unsupported")
    page = None
    if file.locationId:
        match = db.execute(
            "SELECT page_number FROM local_file_locations WHERE file_id=? AND parse_version=? AND location_id=?",
            (fid, version, file.locationId),
        ).fetchone()
        if not match:
            raise fail(409, "version_conflict")
        page = match[0]
    if not bound:
        if (
            source["source_version"] != version
            or not db.execute(
                "SELECT 1 FROM local_file_locations l JOIN kb_nodes n ON n.node_id=l.node_id "
                "WHERE l.file_id=? AND l.parse_version=? AND n.source_id=? AND n.retention_class='source_excerpt' "
                "AND trim(n.body)!='' AND (? IS NULL OR l.location_id=?)",
                (fid, version, "local_file:" + fid, file.locationId, file.locationId),
            ).fetchone()
        ):
            raise fail(404, "not_found")
        return None
    return AddEvidence(
        sourceKey="local_file:" + fid,
        pinnedRevision=version,
        kind="local_file",
        locator=EvidenceLocator(
            page=page, section=None, parseVersion=version, locationId=file.locationId
        ),
    )


def _summary(db, material, excerpts):
    fid = material.sourceKey[11:]
    row = db.execute(
        "SELECT filename,coverage_json FROM local_files_read WHERE file_id=?", (fid,)
    ).fetchone()
    coverage = json.loads(row["coverage_json"])
    total = coverage.get("totalPages", 0)
    pages = set(range(1, total + 1))
    usable = pages.intersection(coverage.get("usablePages", []))
    visual = {
        item.get("page")
        for item in coverage.get("missing", []) + coverage.get("issues", [])
        if isinstance(item, dict)
        and (item.get("bbox") or item.get("regionId") or item.get("code", "").startswith("vision_"))
    }
    loc = material.locator
    selected = (
        [[loc.page, loc.page]] if loc.page else [[1, total]] if total and not loc.locationId else []
    )
    return dict(
        fileId=fid,
        filename=row["filename"],
        totalPages=total,
        textPages=len(usable),
        visualPendingPages=sorted(pages & visual),
        unreadablePages=sorted(pages - usable),
        selectedRanges=selected,
        locationId=loc.locationId,
        parseVersion=material.pinnedRevision,
        estimatedPages=sorted(
            {x["page"] for x in excerpts if x["evidenceId"] == material.evidenceId and x["page"]}
        ),
    )


def _projection(store, db, manifest):
    excerpts = store._excerpts(db, manifest)
    files = [
        _summary(db, m, excerpts)
        for m in manifest.materials
        if m.sourceKey.startswith("local_file:")
    ]
    return files, excerpts


def verify_preview(store, db, manifest, metadata):
    if (
        store.clock() >= metadata["expiresAt"]
        or digest(_projection(store, db, manifest)) != metadata["snapshot"]
    ):
        raise fail(409, "version_conflict")


def preview_library(store, actor, session, body):
    owner, epoch, session_hash = actor
    project = body.projectId
    identity = str(uuid5(NAMESPACE_URL, canonical(["research-preview", owner, body.requestKey])))
    request_digest = digest([session, body.model_dump()])
    with store.writer_transaction(
        owner=owner, authz_version=epoch, auth_session_hash=session_hash
    ) as writer:
        db, control = writer.db, writer.control
        store._authorize(control, *actor, project, write=True)
        store._session_project(db, session, project)
        previous = db.execute(
            "SELECT * FROM agent_material_manifests WHERE manifest_id=?", (identity,)
        ).fetchone()
        if previous:
            metadata = json.loads(previous["body_json"])["_preview"]
            if previous["session_id"] != session or previous["study_id"] != project:
                raise fail(404, "not_found")
            if previous["state"] == "revoked":
                raise fail(409, "source_revoked")
            if request_digest != metadata["request"]:
                raise fail(409, "request_key_conflict")
            _, manifest = store._gate(identity, previous["digest"], 1, writer=writer, owner=owner)
            view = store._view(previous, manifest)
            files, _ = _projection(store, db, manifest)
        else:
            pins = []
            for eid in body.evidenceIds:
                row = db.execute(
                    "SELECT projection_json FROM agent_project_evidence WHERE study_id=? AND evidence_id=?",
                    (project, eid),
                ).fetchone()
                if not row:
                    raise fail(404, "not_found")
                item = ProjectEvidenceItem.model_validate_json(row[0])
                if item.id != eid:
                    raise fail(409, "version_conflict")
                pins.append(item)
            checked = [
                _check_file(store, writer, owner, session, project, file) for file in body.files
            ]
            for item in pins:
                if item.kind == "local_file":
                    _check_file(
                        store,
                        writer,
                        owner,
                        session,
                        project,
                        FileRequest(
                            fileId=item.sourceKey[11:],
                            parseVersion=item.pinnedRevision,
                            locationId=item.locator.locationId,
                        ),
                    )
            for file, pin in zip(body.files, checked, strict=True):
                if pin is None:
                    error = fail(404, "binding_missing")
                    error.detail["fileId"] = file.fileId
                    raise error
                pins.append(store._pin(db, control, *actor, project, pin))
            if not pins:
                raise fail(422, "no_readable_material")
            if len({p.id for p in pins}) != len(pins):
                raise fail(422, "duplicate_evidence")
            selections = [
                ManifestSelectionInput(
                    evidenceId=p.id,
                    pinnedRevision=p.pinnedRevision,
                    expectedUse="private_context"
                    if p.kind in {"local_file", "report_excerpt"}
                    else "public_lookup",
                )
                for p in pins
            ]
            create = CreateMaterialManifest(
                projectId=project,
                query=body.query,
                days=30,
                mode="local_skill",
                selections=selections,
            )
            try:
                view = store._create(db, control, *actor, session, create, identity=identity)
            except HTTPException as error:
                if (
                    error.status_code == 409
                    and error.detail.get("reason") == "source_revision_changed"
                ):
                    raise fail(409, "version_conflict") from None
                raise
            manifest = view.manifest
            files, excerpts = _projection(store, db, manifest)
            if not excerpts:
                raise fail(422, "no_readable_material")
            expiry = db.execute(
                "SELECT min(readable_until) FROM kb_sources JOIN agent_research_dependencies USING(source_key) WHERE target_kind='manifest' AND target_id=?",
                (identity,),
            ).fetchone()[0]
            deadline = store.clock() + 30 * 86400
            metadata = dict(
                request=request_digest,
                snapshot=digest((files, excerpts)),
                expiresAt=min(expiry or deadline, deadline),
            )
            db.execute(
                "UPDATE agent_material_manifests SET body_json=? WHERE manifest_id=?",
                (canonical(manifest.model_dump(mode="json") | {"_preview": metadata}), identity),
            )
        return dict(
            manifestId=identity,
            revision=view.revision,
            scopeDigest=manifest.digest,
            files=files,
            estimatedMaxCalls=max(map(len, WORKFLOWS.values())),
            expiresAt=metadata["expiresAt"],
            view=view,
        )
