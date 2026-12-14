"""Offline upload, project authorization and atomic confirmation."""

import asyncio
import json
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
import test_local_files as local
import test_project_evidence as pins
import test_skill_workflow as wf

env, evidence, manifests, no_network, runs = (
    wf.env,
    wf.evidence,
    wf.manifests,
    wf.no_network,
    wf.runs,
)
files = local.files
OWNER = wf.OWNER


def post(runs, items, **patch):
    return pins.call(
        runs,
        "POST",
        f"/api/agent/sessions/{runs.session}/research-materials/preview",
        json=dict(
            projectId=runs.env.studies[OWNER],
            query="Compare throughput",
            files=items,
            evidenceIds=[],
            requestKey="preview",
        )
        | patch,
    )


def confirm(runs, result, **patch):
    return pins.call(
        runs,
        "POST",
        f"/api/agent/sessions/{runs.session}/material-manifests/{result['manifestId']}/confirm-and-start",
        json=dict(
            skillKey="paper_reading",
            workflowVersion="v1",
            confirmExplicit=True,
            expectedRevision=result["revision"],
            expectedDigest=result["scopeDigest"],
            requestKey="start",
        )
        | patch,
    )


@pytest.fixture
def paper(env, runs):
    fid, body = pins.local_source(env)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE local_file_bindings SET scope='study',target_id=?", (env.studies[OWNER],)
        )
        db.execute(
            "UPDATE local_file_versions SET coverage_json=?",
            (
                json.dumps(
                    dict(
                        totalPages=2,
                        usablePages=[1],
                        issues=[dict(code="vision_unconfigured", page=1)],
                    )
                ),
            ),
        )
        db.execute(
            "INSERT INTO kb_nodes(node_id,source_id,level,kind,title,body,retention_class,created_at,updated_at) VALUES('node',?,3,'paragraph','paragraph',?,'source_excerpt',1,1)",
            (
                body["sourceKey"],
                "We evaluate throughput under identical workloads and report a significant latency reduction. "
                * 5,
            ),
        )
    return dict(fileId=fid, parseVersion=body["pinnedRevision"])


def test_upload_and_start_without_rebinding(runs, files, env, monkeypatch):
    file = local.ready(files, target=dict(studyId=env.studies[OWNER]))
    counts = dict(connect=0, execute=0, close=0)
    original = sqlite3.connect

    def trace(key):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[key] += 1

    class Traced(sqlite3.Connection):
        def close(self):
            trace("close")
            return super().close()

    def connect(*args, **kwargs):
        trace("connect")
        kwargs.setdefault("factory", Traced)
        db = original(*args, **kwargs)
        db.set_trace_callback(lambda _: trace("execute"))
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)
    result = post(runs, [dict(fileId=file["fileId"], parseVersion=file["parseVersion"])])
    assert result.status_code == 201, result.text
    assert confirm(runs, result.json()).status_code == 202
    assert counts == dict(connect=0, execute=0, close=0)
    assert not any(name.split(".")[0] == "isage" for name in sys.modules)
    with env.kb.connection(OWNER) as db:
        for table in (
            "local_files",
            "local_file_bindings",
            "agent_project_evidence",
            "agent_material_manifests",
            "agent_skill_runs",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 1


def test_historical_session_opt_in(runs, files, env):
    file = local.ready(files, target=dict(sessionId=runs.session))
    item = dict(fileId=file["fileId"], parseVersion=file["parseVersion"])
    result = post(runs, [item])
    assert result.status_code == 404 and result.json()["detail"]["code"] == "binding_missing"
    assert result.json()["detail"]["fileId"] == file["fileId"]
    assert post(runs, []).status_code == 422
    assert (
        files[0]
        .post(
            f"/api/agent/local-files/{file['fileId']}/bindings",
            json=dict(scope="study", studyId=env.studies[OWNER]),
        )
        .is_success
    )
    assert post(runs, [item]).status_code == 201


@pytest.mark.parametrize("used", [True, False])
def test_unbound_with_independent_session_never_offers_repair(runs, files, env, used):
    file = local.ready(files, target=dict(sessionId=runs.session))
    item = dict(fileId=file["fileId"], parseVersion=file["parseVersion"])
    bindings = files[1].bind(
        OWNER, file["fileId"], dict(scope="study", studyId=env.studies[OWNER])
    )["file"]["bindings"]
    if used:
        view = post(runs, [item]).json()
    files[1].unbind(
        OWNER, file["fileId"], next(x["bindingId"] for x in bindings if x["scope"] == "study")
    )
    result = post(runs, [item], requestKey="fresh")
    assert result.status_code == 404 and result.json()["detail"]["code"] == "not_found"
    if used:
        assert confirm(runs, view).json()["detail"]["code"] == "source_revoked"


def test_cross_owner_and_unknown_identical(runs, paper, env):
    other = env.kb.create_session(wf.OTHER, study_id=env.studies[wf.OTHER])

    def probe(item):
        return pins.call(
            runs,
            "POST",
            f"/api/agent/sessions/{other}/research-materials/preview",
            owner=wf.OTHER,
            json=dict(
                projectId=env.studies[wf.OTHER],
                query="test",
                files=[item],
                evidenceIds=[],
                requestKey="other",
            ),
        )

    unknown = probe(paper | dict(fileId=str(uuid4())))
    actual = probe(paper)
    assert actual.status_code == unknown.status_code == 404 and actual.json() == unknown.json()


@pytest.mark.parametrize(
    ("patch", "status", "code"),
    [
        (dict(pages=[[1, 1]]), 422, "page_subset_unsupported"),
        (dict(locationId="missing"), 409, "version_conflict"),
        (dict(parseVersion="old"), 409, "version_conflict"),
        (dict(text="untrusted"), 422, "invalid_request"),
    ],
)
def test_invalid_scope(runs, paper, patch, status, code):
    result = post(runs, [paper | patch])
    assert result.status_code == status and result.json()["detail"]["code"] == code


def test_rollback_after_pin(runs, paper, env):
    assert post(runs, [paper, paper]).status_code == 422
    with env.kb.connection(OWNER) as db:
        for table in (
            "agent_project_evidence",
            "agent_material_manifests",
            "agent_research_dependencies",
        ):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()


def test_concurrent_replay_and_changed_content(runs, paper, env):
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: post(runs, [paper | dict(pages=[[1, 2]])]), range(2)))
    assert all(r.status_code == 201 for r in results), results[0].text
    view = results[0].json()
    assert view == results[1].json()
    file = view["files"][0]
    assert (
        file["selectedRanges"] == [[1, 2]]
        and file["visualPendingPages"] == [1]
        and file["unreadablePages"] == [2]
    )
    assert post(runs, [paper], query="changed").status_code == 409
    assert (
        confirm(runs, view, expectedDigest="0" * 64).json()["detail"]["code"] == "version_conflict"
    )
    with env.kb.transaction(OWNER) as db:
        for table in ("agent_project_evidence", "agent_material_manifests"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 1
        db.execute("UPDATE kb_nodes SET body='changed' WHERE node_id='node'")
    assert confirm(runs, view).json()["detail"]["code"] == "version_conflict"


def test_location_and_drift_at_confirmation(runs, paper, env):
    with env.kb.connection(OWNER) as db:
        location = db.execute("SELECT location_id FROM local_file_locations").fetchone()[0]
    selected = paper | dict(locationId=location)
    view = post(runs, [selected]).json()
    assert view["files"][0]["selectedRanges"] == [[1, 1]]
    assert view["files"][0]["locationId"] == location
    with env.kb.transaction(OWNER) as db:
        db.execute("DELETE FROM local_file_locations WHERE location_id=?", (location,))
    assert confirm(runs, view).json()["detail"]["code"] == "version_conflict"


def test_confirm_replay_after_explicit_rebind_is_revoked(runs, paper, files, env):
    view = post(runs, [paper]).json()
    assert confirm(runs, view).status_code == 202
    with env.kb.connection(OWNER) as db:
        binding = db.execute("SELECT binding_id FROM local_file_bindings").fetchone()[0]
    files[1].unbind(OWNER, paper["fileId"], binding)
    files[1].bind(OWNER, paper["fileId"], dict(scope="study", studyId=env.studies[OWNER]))
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT state FROM agent_skill_runs").fetchone()[0] == "revoked"
        assert db.execute("SELECT state FROM agent_material_manifests").fetchone()[0] == "revoked"
    assert confirm(runs, view).status_code == 409


def test_explicit_pin_reuse_and_extra_confirm_fields(runs, paper, env):
    view = post(runs, [paper]).json()
    evidence_id = view["view"]["manifest"]["materials"][0]["evidenceId"]
    replay = post(runs, [], evidenceIds=[evidence_id], requestKey="manual").json()
    assert replay["files"] == view["files"]
    assert confirm(runs, view, files=[paper]).status_code == 422
    assert confirm(runs, view, expectedRevision=2).json()["detail"]["code"] == "version_conflict"
    assert confirm(runs, view).status_code == 202
    assert confirm(runs, view).status_code == 202
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT count(*) FROM agent_skill_runs").fetchone()[0] == 1
