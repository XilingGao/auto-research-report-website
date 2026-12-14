"""Real host, cookie/CSRF, PDF parser, SQLite and Go SSE client. No external HTTP."""

import asyncio
import hashlib
import json
import sqlite3
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pymupdf
import pytest
import test_nature_skill_executor as nature
import test_notes_memory_and_rbac_api as seed
from fastapi.testclient import TestClient

from research_workbench.agent_runtime import answer_llm
from research_workbench.agent_skills.material_manifest import MaterialManifestStore, _page_blocks
from research_workbench.app import create_app
from research_workbench.auth import AuthConfig
from research_workbench.auth.security import csrf_token
from research_workbench.config import WorkbenchConfig
from research_workbench.project_evidence.store import canonical

no_network = nature.no_network
OWNER, OTHER = seed.OWNER, seed.OTHER
AGENT = "/api/agent"
SKILL = dict(skillKey="paper_reading", workflowVersion="v1")


@pytest.fixture
def site(tmp_path, monkeypatch):
    config = WorkbenchConfig(
        seed.ORIGIN,
        tmp_path / "state",
        answer_llm=answer_llm.AnswerLLMConfig(api_key=nature.SECRET),
    )
    seed._build_baseline(config.database, 4)
    seed._seed_members(config.database, 4)
    go = nature.GoMock()
    monkeypatch.setattr(
        answer_llm, "_PublicTransport", lambda **kwargs: httpx.MockTransport(go.handle)
    )
    app = create_app(
        config=config,
        auth_config=AuthConfig(seed.ORIGIN, "offline", "offline", bootstrap_github_id=7003),
    )
    with TestClient(app, base_url=seed.ORIGIN) as client:
        auth = app.state.workbench_auth.store
        store = app.state.skill_runs.service

        def headers(owner):
            token = auth.create_session_for_user(owner, 3600)
            return {
                "Cookie": f"{seed.COOKIE}={token}",
                "Origin": seed.ORIGIN,
                "X-CSRF-Token": csrf_token(token),
            }

        client.headers.update(headers(OWNER))
        store.control.configure_agent_meta(
            OWNER,
            daily_turn_limit=200,
            daily_token_limit=100_000_000,
            daily_cost_nusd_limit=100_000_000_000,
            execution_limit=5,
            stream_limit=2,
            burst_60s_limit=1000,
        )
        project = app.state.research_store.create_study(
            OWNER, "Research", idempotency_key=str(uuid4())
        )[0]["id"]

        def session():
            result = client.post(AGENT + "/sessions", json={"studyId": project})
            assert result.status_code == 201, result.text
            return AGENT + "/sessions/" + result.json()["sessionId"]

        yield SimpleNamespace(
            client=client,
            go=go,
            store=store,
            project=project,
            path=session(),
            session=session,
            headers=headers,
        )
        assert go.model_calls == 0


@pytest.fixture
def pdf(site):
    with pymupdf.open() as doc:
        for i in range(1, 11):
            doc.new_page().insert_text(
                (60, 110),
                f"Observed latency on trial {i} was {i + 12} milliseconds under fixed load.",
            )
        data = doc.tobytes()
    return upload_pdf(site, data, 10)


def upload_pdf(site, data, count):
    resp = site.client.post(
        AGENT + "/local-files",
        params=dict(filename="measurements.pdf", studyId=site.project),
        headers={"Content-Type": "application/octet-stream", "Idempotency-Key": str(uuid4())},
        content=data,
    )
    assert resp.status_code == 202, resp.text
    file_id = resp.json()["file"]["fileId"]
    path = AGENT + "/local-files/" + file_id
    deadline = time.monotonic() + 90
    while True:
        file = site.client.get(path, params=dict(studyId=site.project)).json()["file"]
        if file["state"] == "ready":
            break
        assert time.monotonic() < deadline and file["state"] != "failed", file
        time.sleep(0.1)
    data = {"segments": []}
    for offset in range(0, count, 100):
        batch = site.client.get(
            path + "/content",
            params=dict(
                sessionId=site.path.split("/")[-1],
                parseVersion=file["parseVersion"],
                limit=100,
                offset=offset,
            ),
        ).json()
        data["segments"].extend(batch["segments"])
    assert len(data["segments"]) == count
    return data


def draft(site, pdf=None, *, exact=False, mode="local_skill"):
    payload = nature.pins.payload()
    if pdf:
        segment = pdf["segments"][-1]
        locator = nature.pins.LOCATOR | dict(parseVersion=segment["parseVersion"])
        if exact:
            locator.update(locationId=segment["locationId"], page=segment["location"]["page"])
        payload.update(
            sourceKey="local_file:" + segment["fileId"],
            pinnedRevision=segment["parseVersion"],
            locator=locator,
        )
    pin = site.client.post(f"{AGENT}/projects/{site.project}/evidence", json=payload)
    assert pin.status_code == 201, pin.text
    selection = nature.mm.selection(pin.json(), "private_context" if pdf else "public_lookup")
    result = site.client.post(
        site.path + "/material-manifests",
        json=dict(
            projectId=site.project,
            query="Measure latency",
            days=7,
            mode=mode,
            selections=[selection],
        ),
    )
    assert result.status_code == 201, result.text
    view = result.json()
    body = dict(
        expectedDigest=view["manifest"]["digest"],
        expectedRevision=view["revision"],
        requestKey=str(uuid4()),
        confirmExplicit=True,
    )
    return view["id"], body


def route(site, mid):
    return f"{site.path}/material-manifests/{mid}/confirm"


def read(site, mid):
    return site.client.get(f"{AGENT}/material-manifests/{mid}").json()


def empty_ledger(site):
    assert not site.go.calls
    with site.store.control.connection() as db:
        for table in ("wb_agent_calls", "wb_agent_usage_ledger"):
            assert db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0
    with site.store.kb.connection(OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_skill_runs").fetchone()


def test_draft_clues_and_executor(site):
    mid, body = draft(site)
    old = SKILL | dict(manifestId=mid, requestKey=body["requestKey"])
    legacy = site.path + "/skill-runs"
    resp = site.client.post(legacy, json=old)
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["reason"] == "confirmation_required"
    url = route(site, mid)
    resp = site.client.post(url + "-and-start", json=body | SKILL)
    assert resp.status_code == 422 and resp.json()["detail"]["code"] == "no_readable_material", (
        resp.text
    )
    assert read(site, mid)["state"] == "draft"
    runner = site.client.app.state.skill_runs.runner
    executor, runner.executor = runner.executor, None
    resp = site.client.post(url + "-and-start", json=body | SKILL)
    assert resp.status_code == 503 and resp.json()["detail"]["code"] == "stage_executor_unavailable"
    assert read(site, mid)["state"] == "draft"
    runner.executor = executor
    resp = site.client.post(url, json=body)
    assert resp.status_code == 422 and resp.json()["detail"]["code"] == "no_readable_material"
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)


def test_deep_research_clue_confirmation_unchanged(site):
    mid, body = draft(site, mode="deep_research")
    resp = site.client.post(route(site, mid), json=body)
    assert resp.status_code == 200 and resp.json()["state"] == "confirmed"
    empty_ledger(site)


def test_confirmed_material_disappears_before_legacy_start(site, pdf):
    mid, body = draft(site, pdf)
    assert site.client.post(route(site, mid), json=body).status_code == 200
    with site.store.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_nodes SET body='' WHERE retention_class='source_excerpt'")
    resp = site.client.post(
        site.path + "/skill-runs", json=SKILL | dict(manifestId=mid, requestKey=body["requestKey"])
    )
    assert resp.status_code == 422 and resp.json()["detail"]["code"] == "no_readable_material"
    empty_ledger(site)


@pytest.mark.parametrize("bound", [True, False])
def test_confirmation_drift_before_first_run(site, pdf, bound):
    mid, body = draft(site, pdf)
    url = route(site, mid)
    assert site.client.post(url, json=body).status_code == 200
    attempt = body if bound else body | dict(requestKey=str(uuid4()))
    for patch in (dict(expectedDigest="0" * 64), dict(expectedRevision=2)):
        for path, payload in ((url, attempt), (url + "-and-start", attempt | SKILL)):
            resp = site.client.post(path, json=payload | patch)
            assert resp.status_code == 409, resp.text
            detail = resp.json()["detail"]
            if bound:
                assert detail["code"] == "request_key_conflict"
            else:
                assert detail["code"] == "manifest_rebuild_required"
                assert detail["reason"] == "confirmation_changed"
    assert site.client.post(url, json=body).status_code == 200
    assert read(site, mid)["state"] == "confirmed"
    empty_ledger(site)


@pytest.mark.parametrize("skill", list(nature.WORKFLOWS))
def test_pdf_to_artifacts(site, pdf, skill):
    exact = skill in ("paper_reading", "method_design")
    mid, body = draft(site, pdf, exact=exact)
    url = route(site, mid)
    if skill == "method_design":
        confirmed = site.client.post(url, json=body)
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["state"] == "confirmed" and not confirmed.json()["canConfirm"]
    data = body | SKILL | dict(skillKey=skill)
    result = site.client.post(url + "-and-start", json=data)
    assert result.status_code == 202, result.text
    run = AGENT + "/skill-runs/" + result.json()["id"]
    final = site.client.get(run).json()
    assert final["state"] == "completed", final
    assert "event: run." in site.client.get(run + "/events").text
    for artifact in final["artifacts"]:
        assert site.client.get(run + "/artifacts/" + artifact["id"]).json()["markdown"]
    expected = pdf["segments"][-1:] if exact else pdf["segments"]
    for payload in site.go.payloads:
        excerpts = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert [e["locationId"] for e in excerpts] == [s["locationId"] for s in expected]
        assert [e["text"] for e in excerpts] == [s["text"] for s in expected]
        assert [e["page"] for e in excerpts] == [s["location"]["page"] for s in expected]
        assert "Observed latency" in excerpts[0]["text"]
        content = excerpts[0]["text"] if exact else canonical(excerpts)
        assert (
            final["receipts"][0]["consumedDigest"] == hashlib.sha256(content.encode()).hexdigest()
        )
    assert read(site, mid)["receipts"] == final["receipts"]
    assert site.client.post(url + "-and-start", json=data).json() == final
    clash = site.client.post(
        url + "-and-start",
        json=data | dict(skillKey="method_design" if skill != "method_design" else "paper_reading"),
    )
    assert clash.status_code == 409 and clash.json()["detail"]["code"] == "request_key_conflict"
    if skill == "paper_reading":
        another, other = draft(site, pdf)
        conflict = site.client.post(
            route(site, another) + "-and-start",
            json=other | SKILL | dict(requestKey=body["requestKey"]),
        )
        assert (
            conflict.status_code == 409
            and conflict.json()["detail"]["code"] == "request_key_conflict"
        )
        assert read(site, another)["state"] == "draft"
    assert site.go.calls == [s.stageKey for s in nature.WORKFLOWS[skill]]
    with site.store.control.connection() as db:
        assert db.execute("SELECT count(*) FROM wb_agent_calls").fetchone()[0] == len(site.go.calls)


@pytest.mark.parametrize("start", [False, True])
def test_explicit_cas_and_permissions(site, start):
    mid, body = draft(site)
    url = route(site, mid)
    if start:
        url += "-and-start"
        body.update(SKILL)
    for invalid in (False, 1, "true", None):
        assert site.client.post(url, json=body | dict(confirmExplicit=invalid)).status_code == 422
    for patch in (dict(requestKey="bad key"), dict(expectedRevision=True), dict(ownerId=OWNER)):
        assert site.client.post(url, json=body | patch).status_code == 422
    for patch in (dict(expectedDigest="0" * 64), dict(expectedRevision=2)):
        response = site.client.post(url, json=body | patch)
        assert (
            response.status_code == 409
            and response.json()["detail"]["reason"] == "confirmation_changed"
        )
    assert site.client.post(url.replace(site.path, site.session()), json=body).status_code == 404
    assert site.client.post(url, json=body, headers=site.headers(OTHER)).status_code == 404
    with site.store.control.transaction() as db:
        db.execute("UPDATE wb_auth_members SET role='viewer' WHERE user_id=?", (OTHER,))
    assert site.client.post(url, json=body, headers=site.headers(OTHER)).status_code == 403
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)


def test_quota_rollback(site, pdf):
    mid, body = draft(site, pdf)
    with site.store.control.transaction() as db:
        db.execute("UPDATE wb_agent_meta SET daily_turn_limit=0 WHERE owner_user_id=?", (OWNER,))
    resp = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert resp.status_code == 409 and resp.json()["detail"]["code"] == "quota_exceeded", resp.text
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)


def test_disabled_during_stage_denies_stream_and_artifact(site, pdf):
    mid, body = draft(site, pdf)

    def disable():
        with site.store.control.transaction() as db:
            db.execute("UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,))

    async def hook(key):
        if len(site.go.calls) == 2:
            await asyncio.to_thread(disable)

    site.go.hook = hook
    resp = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert resp.status_code == 202, resp.text
    assert len(site.go.calls) == 2
    with site.store.kb.connection(OWNER) as db:
        aid = db.execute("SELECT artifact_id FROM agent_skill_artifacts").fetchone()[0]
    run = AGENT + "/skill-runs/" + resp.json()["id"]
    for path in (run + "/events", run + "/artifacts/" + aid):
        assert site.client.get(path).status_code in (401, 403)


# The deferred router lets the test remove text between enqueue and stage read.
env, evidence, manifests, runs = nature.env, nature.evidence, nature.manifests, nature.runs


def test_empty_at_execution_and_http_sqlite_off_loop(runs, env, monkeypatch):
    owner = nature.OWNER
    selection = nature.mm.selection(
        nature.pins.pin(runs, **nature.pins.report_source(runs, env)), "private_context"
    )
    counts = dict(connect=0, execute=0)
    original = sqlite3.connect

    def trace(key):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[key] += 1

    def connect(*args, **kwargs):
        trace("connect")
        db = original(*args, **kwargs)
        db.set_trace_callback(lambda sql: trace("execute"))
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)
    view = nature.mm.draft(runs, items=[selection], mode="local_skill")
    body = dict(
        expectedDigest=view["manifest"]["digest"],
        expectedRevision=1,
        requestKey="defer",
        confirmExplicit=True,
    )
    url = f"{AGENT}/sessions/{runs.session}/material-manifests/{view['id']}/confirm"
    assert nature.pins.call(runs, "POST", url, json=body).status_code == 200
    result = nature.pins.call(runs, "POST", url + "-and-start", json=body | SKILL)
    assert result.status_code == 202, result.text
    with env.kb.transaction(owner) as db:
        db.execute("UPDATE kb_nodes SET body=''")
    go = nature.GoMock()
    runs.runner.executor = nature.NatureSkillExecutor(
        runs.runs, answer_llm.AnswerLLMConfig(api_key=nature.SECRET), client_factory=go.client
    )
    asyncio.run(runs.runner.execute(runs.actor, result.json()["id"]))
    final = nature.wf.get(runs, result.json()).json()
    assert final["state"] == "failed" and final["errorCode"] == "no_readable_material"
    assert not go.calls and not nature.calls(runs)
    assert nature.attempts(runs)[0]["billing_state"] == "none"
    assert counts == dict(connect=0, execute=0)
    print(
        f"event_loop sqlite3 connect/execute = {counts['connect']}/{counts['execute']}, model_calls = {go.model_calls}"
    )


def paper(site, cover_only=False, *, bibliography=False):
    sections = [
        "Abstract Introduction",
        "Goodput definition TTFT TPOT",
        "Problem formulation",
        "System overview",
        "Design prefill decode",
        "Algorithm placement",
        "Algorithm search",
        "Algorithm periodic replanning",
        "Experiments 6.1 Testbed 32 A100",
        "Results 6.2 ShareGPT",
        "Table 3 6.3 OPT-66B",
        "Ablation 6.4 simulation",
        "Discussion 7 long context limitations",
        "Conclusion",
        "References",
        "References",
        "Appendix",
        "Appendix",
    ]
    cover = [
        "DistServe Disaggregating Prefill and Decoding for Goodput Optimized LLM Serving",
        "USENIX Symposium on Operating Systems Design and Implementation",
        "Department of Computer Science and Engineering University Research Group",
        "Authors and affiliations for the operating systems conference paper",
        "Proceedings of the Symposium on Operating Systems Design and Implementation",
        "https://example.org/conference/osdi24/presentation/distserve",
        "ISBN 978-1-0000000-0-0",
        "Open Access to the Proceedings of the Symposium",
        "Santa Clara",
        "July 2024",
    ]
    # Match the historical first-eight-fragment byte count exactly.
    cover[5] += "/" + "a" * (513 - sum(map(len, cover[:8])))
    with pymupdf.open() as doc:
        for i in range(2 if cover_only else 19):
            page = doc.new_page()
            rows = (
                cover
                if not i or cover_only
                else [
                    (sections[i - 1] if j == 0 else f"Page {i + 1} trial {j}")
                    + " We compare throughput under the same fixed GPU budget and report the observed latency for each configuration against the tuned baseline."
                    for j in range(36 if i <= 12 else 35)
                ]
            )
            if bibliography:
                if i in (14, 15, 16):
                    rows = [
                        f"[{(i - 14) * 35 + j + 1}] A. Researcher et al. Scheduling for language model inference. In Proceedings of the Systems Conference, 2024."
                        for j in range(len(rows))
                    ]
                    if i == 14:
                        rows[0] = "References"
                        rows[2] = (
                            "A. Author, B. Author. A language model achieving 90% of baseline quality, 2023."
                        )
                elif i == 12:
                    rows[20] = "Rate (req/s)   vLLM Real System   Simulator"
                    rows[21] = "2.0 req/s   52.8%   51.0%   deviation 1.8 percentage points"
                    rows[22] = (
                        "Table 2: Comparison of the SLO attainment on real systems and the simulator."
                    )
                elif i == 13:
                    rows[21] = (
                        "Long-context scenarios. For a 1M context window, KV transfer grows linearly; prefill compute grows quadratically."
                    )
                    rows[22] = "8 Related Work"
            for j, line in enumerate(rows):
                page.insert_text((25, 35 + j * 21), line, fontsize=6)
        return upload_pdf(site, doc.tobytes(), 20 if cover_only else 652), sections


@pytest.mark.parametrize("bibliography", [False, True])
def test_whole_paper_page_ranges_and_confirmation(site, bibliography):
    pdf, sections = paper(site, bibliography=bibliography)
    mid, body = draft(site, pdf)
    preview = read(site, mid)["receipts"][0]["reason"]
    if bibliography:
        site.go.failure = lambda key: nature.response(nature.body(key) + "\n[材料:M1 p.3]")
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 202, result.text
    assert len(site.go.payloads) == 3
    segments = pdf["segments"]
    assert sum(len(s["text"].encode()) for s in segments[:8]) == 514
    assert "有截断" in preview
    indices = {s["locationId"]: i for i, s in enumerate(segments)}
    for payload in site.go.payloads:
        size = len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode())
        assert size <= 131072 and size + payload["max_tokens"] + 1024 <= 128000
        parts = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        expected = [i for i in range(1, 20) if not bibliography or i not in (15, 16, 17)]
        assert [x["page"] for x in parts] == expected
        if bibliography:
            content = json.loads(payload["messages"][1]["content"])
            for prior in content["durablePriorArtifacts"]:
                assert f"[材料:{parts[0]['evidenceId']} p.3]" in prior["markdown"]
            pages = {x["page"]: x["text"] for x in parts}
            assert "2.0 req/s   52.8%   51.0%   deviation 1.8 percentage points" in pages[13]
            assert (
                "Table 2: Comparison of the SLO attainment on real systems and the simulator."
                in pages[13]
            )
            assert (
                "Long-context scenarios. For a 1M context window, KV transfer grows linearly; prefill compute grows quadratically."
                in pages[14]
            )
            assert len(pages[13].encode()) > 3400 and len(pages[14].encode()) > 3400
        total = sum(len(x["text"].encode()) for x in parts)
        assert 51000 <= total <= 56000
        assert f"{len(expected)} 页" in preview and str(total) in preview
        for x in parts:
            source = segments[indices[x["locationId"]] : indices[x["endLocationId"]] + 1]
            assert all(s["location"]["page"] == x["page"] for s in source)
            assert x["text"] == "\n".join(s["text"] for s in source)
            if x["page"] > 1:
                assert sections[x["page"] - 2] in x["text"]
        print(
            "coverage",
            total,
            size,
            [
                (
                    x["page"],
                    len(x["text"].encode()),
                    indices[x["locationId"]] + 1,
                    indices[x["endLocationId"]] + 1,
                )
                for x in parts
            ],
        )


def test_cover_only_fails_before_billing(site):
    pdf, _ = paper(site, True)
    mid, body = draft(site, pdf)
    assert "封面" in read(site, mid)["receipts"][0]["reason"]
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 422 and result.json()["detail"]["code"] == "no_readable_material"
    empty_ledger(site)


def test_precise_location_precedes_whole_file(site, pdf):
    views = [read(site, draft(site, pdf, exact=exact)[0]) for exact in (False, True)]
    selections = [
        {
            k: view["manifest"]["materials"][0][k]
            for k in ("evidenceId", "pinnedRevision", "expectedUse")
        }
        for view in views
    ]
    result = site.client.post(
        site.path + "/material-manifests",
        json=dict(
            projectId=site.project,
            query="Measure latency",
            days=7,
            mode="local_skill",
            selections=selections,
        ),
    )
    assert result.status_code == 201, result.text
    view = result.json()
    result = site.client.post(
        route(site, view["id"]) + "-and-start",
        json=SKILL
        | dict(
            expectedDigest=view["manifest"]["digest"],
            expectedRevision=view["revision"],
            requestKey=str(uuid4()),
            confirmExplicit=True,
        ),
    )
    assert result.status_code == 202, result.text
    assert len(site.go.payloads) == 3
    exact = pdf["segments"][-1]
    for payload in site.go.payloads:
        parts = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert parts[0]["locationId"] == exact["locationId"] and parts[0]["text"] == exact["text"]
        assert parts[0]["evidenceId"] == selections[1]["evidenceId"]
        assert parts[1]["evidenceId"] == selections[0]["evidenceId"]


def upload_lines(site, pages):
    with pymupdf.open() as doc:
        for lines in pages:
            page = doc.new_page()
            for i, line in enumerate(lines):
                page.insert_text((35, 60 + i * 30), line, fontsize=9)
        return upload_pdf(site, doc.tobytes(), sum(map(len, pages)))


def test_model_cover_explicit_location_stays_readable(site):
    pdf = upload_lines(
        site,
        [
            [
                "Department of Computer Science and Engineering",
                "Alice Smith, Bob Lee",
                "Efficient Inference for Llama 7B Models",
            ]
        ],
    )
    mid, body = draft(site, pdf, exact=True)
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 202 and len(site.go.calls) == 3
    selected = pdf["segments"][-1]
    for payload in site.go.payloads:
        [part] = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert part["locationId"] == selected["locationId"] and part["text"] == selected["text"]


@pytest.mark.parametrize(
    "readings",
    [
        ["Latency: 12 milliseconds", "Throughput: 300 tokens per second"],
        ["Latency: 12 ms", "Throughput: 300 tokens per second"],
        ["Latency: 12 ms"],
    ],
)
def test_full_and_abbreviated_units_in_report(site, readings):
    lines = ["Department of Computer Science and Engineering", *readings]
    pdf = upload_lines(site, [lines])
    mid, body = draft(site, pdf)
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 202 and len(site.go.calls) == 3
    for payload in site.go.payloads:
        [part] = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert part["page"] == 1 and part["text"] == "\n".join(lines)


@pytest.mark.parametrize(
    "pages",
    [
        [
            [
                "Efficient Inference for Llama Models",
                "Alice Smith, Bob Lee",
                "Department of Computer Science and Engineering",
            ]
        ],
        [
            [
                "Efficient Inference for Llama 7B Models",
                "Alice Smith, Bob Lee",
                "Department of Computer Science and Engineering",
            ]
        ],
        [
            [
                "DistServe: Disaggregating Prefill and Decoding for Goodput-optimized Large Language Model Serving",
                "Alice Smith, Bob Lee",
                "University of Washington",
                "USENIX OSDI 2024",
                "July 2024",
                "https://example.org",
            ]
        ],
        [
            ["Goodput Optimized LLM Serving"],
            ["Alice Smith, Bob Lee", "Department of Computer Science and Engineering"],
        ],
    ],
)
def test_whole_cover_never_reserves(site, pages):
    pdf = upload_lines(site, pages)
    mid, body = draft(site, pdf)
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 422 and result.json()["detail"]["code"] == "no_readable_material"
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)
    assert site.store.control.site_budget.summary()["reserved"] == dict(tokens=0, cost_nusd=0)


@pytest.mark.parametrize(
    "lines", [("Observed latency fell by 30%", "p99=13ms"), ("E=mc^2", "2.4x")]
)
def test_short_technical_pdf(site, lines):
    with pymupdf.open() as doc:
        for line in lines:
            page = doc.new_page()
            # Satisfy the upload parser's native-text minimum using only metadata.
            page.insert_text((35, 60), "Department of Computer Science and Engineering")
            page.insert_text((35, 100), line)
        pdf = upload_pdf(site, doc.tobytes(), 4)
    mid, body = draft(site, pdf)
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 202
    assert len(site.go.calls) == 3
    for payload in site.go.payloads:
        parts = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert [(x["page"], x["text"].splitlines()[-1]) for x in parts] == list(enumerate(lines, 1))


def material(key, location=None):
    return SimpleNamespace(
        sourceKey=key,
        evidenceId=location or key,
        pinnedRevision="v1",
        selected=True,
        exclusionReason=None,
        locator=SimpleNamespace(locationId=location, page=None, parseVersion="v1"),
    )


@pytest.mark.parametrize(
    "text",
    [
        "E=mc^2",
        "p99=13ms",
        "13ms",
        "Latency: 12",
        "Throughput: 300",
        "Goodput: 4.5 requests/s",
        "p99: 13",
        "12 milliseconds",
        "1 millisecond",
        "2 seconds",
        "1 microsecond",
        "9 nanoseconds",
        "300 tokens per second",
        "1 request per second",
        "4.5 requests/s",
        "30 percent",
        "1 byte",
        "2 kilobytes",
        "3 megabytes",
        "4 gigabytes",
        "5 terabytes",
        "2 KB",
        "3 Gbps",
        "延迟：12",
        "吞吐: 300",
        "百分比：30",
        "12毫秒",
        "5微秒",
        "3秒",
        "30%",
        "2.4x",
        "吞吐量翻倍。",
        "采用分层采样",
        "We compare schedulers",
        "Latency fell",
        "Method: fixed load",
        "吞吐量翻倍",
    ],
)
def test_body_evidence_without_minimum_length(text):
    rows = [(str(i), i, text) for i in (1, 2)]
    parts = _page_blocks(material("local_file:paper"), rows, 56000, 24, 2)
    assert [x["text"] for x in parts] == [text, text]


@pytest.mark.parametrize("size", [100, 4000, 7000, 12000])
@pytest.mark.parametrize("pdf_first", [True, False])
def test_mixed_sources_keep_budget_and_location(size, pdf_first, monkeypatch):
    store = object.__new__(MaterialManifestStore)
    pdf = material("local_file:paper")
    report = material("report:large")
    exact = material(pdf.sourceKey, "picked")
    docs = [pdf, report] if pdf_first else [report, pdf]
    manifest = SimpleNamespace(projectId="project", materials=[*docs, exact])
    db = SimpleNamespace(execute=lambda *_: SimpleNamespace(fetchone=lambda: (19,)))

    def segments(db, m, project):
        if m is exact:
            return [("picked", 7, "x" * 18)]
        if m is report:
            return [(None, None, "r" * size)] * 8
        return [
            (str(i), i, "Observed latency fell by 30% under load. " * 180) for i in range(1, 20)
        ]

    monkeypatch.setattr(store, "_segments", segments)
    parts = store._excerpts(db, manifest)
    assert parts[0]["locationId"] == "picked" and parts[0]["text"] == "x" * 18
    assert len(parts) <= 24 and all(0 < len(x["text"].encode()) <= 12000 for x in parts)

    def allocation(m):
        group = [x for x in parts if x["evidenceId"] == m.evidenceId]
        return len(group), sum(len(x["text"].encode()) for x in group)

    pdf_count, pdf_bytes = allocation(pdf)
    report_count, report_bytes = allocation(report)
    assert pdf_count >= 11 and pdf_bytes >= 27000
    assert report_count >= 1 and report_bytes >= min(8 * size, 27000)
    assert 55000 <= 18 + pdf_bytes + report_bytes <= 56000
    print(
        "mixed",
        size,
        pdf_first,
        allocation(pdf),
        allocation(report),
        len(parts),
        18 + pdf_bytes + report_bytes,
    )


def test_short_result_after_long_cover_fragment():
    rows = [("title", 1, "Goodput Optimized LLM Serving"), ("authors", 1, "Alice Smith, Bob Lee")]
    assert _page_blocks(material("local_file:paper"), rows, 56000, 24, 1) == []
    rows.extend(
        [("affiliation", 1, "Department of Computer Science " * 500), ("result", 1, "p99=13ms")]
    )
    parts = _page_blocks(material("local_file:paper"), rows, 56000, 24, 1)
    assert parts[0]["text"] == "p99=13ms" and parts[0]["locationId"] == "result"


@pytest.mark.parametrize("scale", ["7B", "13B", "66B", "70B", "175B", "405B", "1.5B"])
def test_model_scale_alone_is_not_evidence(scale):
    rows = [
        ("title", 1, f"Efficient Inference for Llama-{scale} Models"),
        ("authors", 1, "Alice Smith, Bob Lee"),
        ("date", 1, "Year: 2024"),
    ]
    assert _page_blocks(material("local_file:paper"), rows, 56000, 24, 1) == []


@pytest.mark.parametrize("heading", ["References", "Bibliography", "参考文献"])
def test_reference_page_only_uses_spare_budget(heading):
    source = material("local_file:paper")
    rows = [
        ("a", 1, "We compare latency at 12 ms under a controlled workload. " * 100),
        ("b", 2, heading),
        ("c", 2, "[1] A. Author et al. In Proc. Example, 2024."),
    ]
    assert [x["page"] for x in _page_blocks(source, rows, 4000, 24, 2)] == [1]
    assert [x["page"] for x in _page_blocks(source, rows, 56000, 24, 2)] == [1, 2]
    rows.extend(
        [
            ("d", 2, "[2] Another paper. arXiv:1234.5678"),
            ("e", 2, "[3] Systems. Proceedings of Example, 2023."),
            ("f", 2, "We measured latency: 12 ms in this experiment."),
        ]
    )
    assert [x["page"] for x in _page_blocks(source, rows, 4000, 24, 2)] == [1, 2]
    rows[-1] = ("f", 2, "Observed latency fell by 30%.")
    assert [x["page"] for x in _page_blocks(source, rows, 4000, 24, 2)] == [1, 2]


def test_related_work_with_leading_citations_reaches_all_stages(site):
    with pymupdf.open() as doc:
        for i in range(15):
            page = doc.new_page()
            for j in range(32):
                page.insert_text(
                    (25, 35 + j * 21),
                    f"Page {i + 1} trial {j}. We compare throughput under the same fixed GPU budget and report observed latency for each configuration against the tuned baseline.",
                    fontsize=6,
                )
        page = doc.new_page()
        for j, line in enumerate(
            [
                "8 Related Work",
                "[1] separates prefill and decoding in a shared cluster (2024).",
                "[2] schedules requests under a fixed memory constraint.",
                "[3] instead optimizes the placement of replicas across nodes.",
            ]
        ):
            page.insert_text((25, 35 + j * 21), line, fontsize=6)
        pdf = upload_pdf(site, doc.tobytes(), 484)
    mid, body = draft(site, pdf)
    result = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert result.status_code == 202 and len(site.go.payloads) == 3
    for payload in site.go.payloads:
        parts = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert [x["page"] for x in parts] == list(range(1, 17))
        assert "8 Related Work" in parts[-1]["text"] and "across nodes." in parts[-1]["text"]


@pytest.mark.parametrize(
    "heading", ["8 Related Work", "Related Works", "Background and Related Work", "相关工作", None]
)
def test_related_work_or_single_publication_signal_is_not_bibliography(heading):
    rows = [("core", 1, "We compare latency under a controlled workload. " * 100)]
    if heading:
        rows.append(("heading", 2, heading))
    rows += [
        ("a", 2, "[1] A. Author et al. Proceedings of Example, 2024."),
        (
            "b",
            2,
            "[2] B. Author et al. In Proc. Example, 2023."
            if heading
            else "[2] schedules requests under a fixed constraint.",
        ),
        ("c", 2, "[3] instead optimizes the placement of replicas across nodes."),
    ]
    assert [x["page"] for x in _page_blocks(material("local_file:paper"), rows, 4000, 24, 2)] == [
        1,
        2,
    ]


@pytest.mark.parametrize(
    "count,size,refs,expected", [(1, 60, 24, 60), (24, 2720, 1, 10883), (1, 2720, 1, 2720)]
)
def test_references_reuse_actual_remaining_slots_and_bytes(count, size, refs, expected):
    source = material("local_file:paper")
    rows = [
        (str(i), 1, "We compare latency under a controlled workload.".ljust(size, "x"))
        for i in range(count)
    ]
    reference = "[1] A. Author et al. In Proc. Example, 2024."
    for p in range(2, refs + 2):
        rows.extend([(f"h{p}", p, "References"), (f"r{p}", p, reference)])
    blocks = _page_blocks(source, rows, 56000, 24, refs + 1)
    assert len(blocks) == min(24, refs + 1)
    assert len(blocks[0]["text"].encode()) == expected
    assert blocks[1]["page"] == 2 and blocks[-1]["page"] == refs + 1
    assert all(len(x["text"].encode()) == 55 for x in blocks[1:])
    if refs == 24:
        tight = _page_blocks(source, rows, expected + 110, 24, refs + 1)
        assert [x["page"] for x in tight] == [1, 2, 25]
        assert all(x["text"] == "References\n" + reference for x in tight[1:])
