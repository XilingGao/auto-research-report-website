import errno
import socket

import httpx
import pytest
import test_nature_skill_executor as n

env, evidence, manifests, runs, no_network, go = (
    n.env,
    n.evidence,
    n.manifests,
    n.runs,
    n.no_network,
    n.go,
)


@pytest.fixture(autouse=True)
def enable(runs, go):
    runs.runner.executor.verification = True


@pytest.mark.parametrize(
    "mode",
    ["twice", "success", "previous", "read", "pool", "certificate", "cancel", "expired", "crash"],
)
def test_network_attempts(runs, env, go, mode, monkeypatch):
    view, _, _ = n.local_manifest(runs, env)
    ledger = runs.runs.ledger
    if mode == "crash":
        original = ledger._settle_site

        def fail(*args, **kwargs):
            original(*args, **kwargs)
            raise RuntimeError("rollback")

        monkeypatch.setattr(ledger, "_settle_site", fail)

    def failure(key):
        if mode == "previous" and key == "ingest_evidence":
            return
        if mode == "success" and len(go.calls) > 1:
            return
        if mode == "read":
            raise httpx.ReadTimeout("read")
        if mode == "pool":
            raise httpx.PoolTimeout("pool")
        if mode == "certificate":
            raise httpx.ConnectError("certificate verify failed")
        if mode in {"expired", "cancel"}:
            with env.kb.transaction(n.OWNER) as db:
                db.execute(
                    "UPDATE agent_skill_runs SET "
                    + (
                        "lease_until=0"
                        if mode == "expired"
                        else "state='cancelled',lease_token=NULL"
                    )
                )
        raise httpx.ConnectError("offline") from ConnectionRefusedError(
            errno.ECONNREFUSED, "refused"
        )

    go.failure = failure
    run, _ = n.wf.create(runs, view=view)
    final = n.wf.get(runs, run).json()
    calls = n.calls(runs)
    wallet = env.control.site_budget.summary()
    usage = env.control.get_daily_usage_summary(n.OWNER)
    if mode in {"read", "pool", "certificate", "crash"}:
        assert len(go.calls) == 1 and calls[0]["state"] == "sent_unknown"
        assert usage["turns"] == 1 and not final["nextStage"]
        assert wallet["used"] == dict(tokens=0, cost_nusd=0)
        assert wallet["reserved"]["tokens"] > 0 and wallet["reserved"]["cost_nusd"] > 0
        return
    paid = {"success": 3, "previous": 1}.get(mode, 0)
    assert len(go.calls) == paid + (2 if mode in {"twice", "previous"} else 1)
    assert usage == dict(turns=paid, tokens=40 * paid, cost_nusd=n.COST * paid)
    assert wallet["used"] == dict(tokens=40 * paid, cost_nusd=n.COST * paid)
    assert wallet["reserved"] == dict(tokens=0, cost_nusd=0)
    with env.control.connection() as db:
        rows = db.execute(
            "SELECT turn_id,charged_turn FROM wb_agent_usage_ledger WHERE owner_user_id=?",
            (n.OWNER,),
        ).fetchall()
    assert sum(row["charged_turn"] for row in rows) == paid
    assert len({c["call_id"] for c in calls}) == len(calls)
    if mode == "twice":
        assert len(rows) == 1 and rows[0]["charged_turn"] == 0
        assert {c["call_id"] for c in calls} == {
            rows[0]["turn_id"] + suffix for suffix in (":1", ":2")
        }
    unsent = [c for c in calls if c["state"] == "not_started"]
    assert len(unsent) == len(calls) - paid
    ledger.mark_call_provably_unsent(unsent[0]["call_id"], finish_nature=True)
    assert usage == env.control.get_daily_usage_summary(n.OWNER)
    assert env.control.site_budget.summary() == wallet
    if mode == "twice":
        assert all(item["status"] != "consumed" for item in final["receipts"])
    if mode == "previous":
        assert any(item["consumerStage"] == "ingest_evidence" for item in final["receipts"])


def test_cross_database_interruption_restores_proved_unsent_on_reopen(runs, env, go, monkeypatch):
    view, _, _ = n.local_manifest(runs, env)

    def failure(key):
        raise httpx.ConnectTimeout("mock")

    go.failure = failure

    def interrupted(*args, **kwargs):
        raise RuntimeError("private connection lost")

    monkeypatch.setattr(runs.runs, "record_model_billing", interrupted)
    run, _ = n.wf.create(runs, view=view)
    final = n.wf.get(runs, run).json()
    assert len(go.calls) == 1
    assert all(item["status"] != "consumed" for item in final["receipts"])
    assert env.control.get_daily_usage_summary(n.OWNER) == dict(turns=0, tokens=0, cost_nusd=0)
    assert env.control.site_budget.summary()["used"] == dict(tokens=0, cost_nusd=0)
    assert n.attempts(runs)[0]["billing_state"] == "none"


def test_connection_error_after_bytes_never_retried(runs, env, go):
    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"choices":[{"delta":{"content":"partial"}}]}\\n\\n'
            raise httpx.ConnectError("late")

    go.failure = lambda key: httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=Broken()
    )
    run, _ = n.wf.create(runs)
    final = n.wf.get(runs, run).json()
    assert len(go.calls) == 1 and final["errorCode"] == "billing_unknown"
    assert not final["nextStage"] and n.calls(runs)[0]["state"] == "sent_unknown"


@pytest.mark.parametrize("mode", ["tls", "dns", "unknown", "connected", "untraced"])
def test_no_retry_without_transient_tcp_proof(runs, env, go, mode):
    original = go.handle

    async def handle(request):
        trace = request.extensions["trace"]
        if mode == "untraced":

            async def ignore(*args):
                pass

            request.extensions["trace"] = ignore
        else:

            async def traced(name, info):
                await trace(name, info)
                if mode in {"tls", "connected"}:
                    await trace("connection.connect_tcp.complete", {})
                if mode == "tls":
                    await trace("connection.start_tls.started", {})
                    await trace("connection.start_tls.failed", {})

            request.extensions["trace"] = traced
        return await original(request)

    go.handle = handle

    def fail(key):
        if mode == "dns":
            raise httpx.ConnectError("connect") from socket.gaierror(socket.EAI_NONAME, "unknown")
        if mode == "unknown":
            raise httpx.ConnectError("unknown")
        raise httpx.ConnectTimeout("handshake timed out")

    go.failure = fail
    run, _ = n.wf.create(runs)
    assert n.wf.get(runs, run).json()["errorCode"] == "billing_unknown"
    assert len(go.calls) == 1 and n.calls(runs)[0]["state"] == "sent_unknown"


@pytest.mark.parametrize("retry", [False, True])
def test_paid_private_interruption(runs, env, go, monkeypatch, retry):
    view, _, _ = n.local_manifest(runs, env)

    def fail(key):
        if retry and len(go.calls) == 1:
            raise httpx.ConnectTimeout("tcp")

    go.failure = fail
    original = runs.runs.record_model_billing

    def interrupt(*args, **kwargs):
        if kwargs.get("cost") == n.COST:
            raise RuntimeError("private failure")
        return original(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(runs.runs, "record_model_billing", interrupt)
        run, _ = n.wf.create(runs, view=view)
    for _ in range(3):
        final = n.wf.get(runs, run).json()
        assert final["state"] == "partial" and final["nextStage"] == "causal_chain_reading", final
        assert final["completedStages"] == ["ingest_evidence"] and not final["errorCode"]
        root = f"/api/agent/skill-runs/{run['id']}/verification?artifactId="
        assert (
            n.pins.call(runs, "GET", root + final["artifacts"][0]["id"]).json()["finish"] == "stop"
        )
        assert any(item["status"] == "consumed" for item in final["receipts"])
        assert len(go.calls) == 1 + retry
        assert n.attempts(runs)[0]["billing_state"] == "settled"
        assert n.attempts(runs)[0]["cost_units"] == n.COST
        assert env.control.get_daily_usage_summary(n.OWNER) == dict(
            turns=1, tokens=40, cost_nusd=n.COST
        )
        assert env.control.site_budget.summary()["used"] == dict(tokens=40, cost_nusd=n.COST)


@pytest.mark.parametrize("legacy", [False, True])
def test_site_interruption_and_late_reconciliation(runs, env, go, monkeypatch, legacy):
    ledger = runs.runs.ledger

    def interrupt(*args, **kwargs):
        raise RuntimeError("private failure")

    with monkeypatch.context() as patch:
        patch.setattr(ledger, "_settle_site", interrupt)
        run, _ = n.wf.create(runs)
    if legacy:
        # Snapshot produced by a worker interrupted before writing any diagnosis.
        with env.kb.transaction(n.OWNER) as db:
            db.execute("DELETE FROM research_stage_record WHERE record_kind!='call_cursor'")
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=json_set(checkpoint_json,'$.errorCode','stage_execution_failed')"
            )
    root = f"/api/agent/skill-runs/{run['id']}/verification?attempt=1"
    wallet = env.control.site_budget.summary()
    member = env.control.get_daily_usage_summary(n.OWNER)
    assert member["turns"] == 1 and member["tokens"] > 0 and wallet["reserved"]["cost_nusd"] > 0
    for _ in range(3):
        final = n.wf.get(runs, run).json()
        diag = n.pins.call(runs, "GET", root).json()
        assert final["errorCode"] == diag["finish"] == "billing_unknown" and not final["nextStage"]
        assert diag["nextAction"] == "reconcile" and "private failure" not in str((diag, final))
        assert n.attempts(runs)[0]["billing_state"] == "unknown_pending"
        assert (
            env.control.site_budget.summary() == wallet
            and env.control.get_daily_usage_summary(n.OWNER) == member
        )
        assert len(go.calls) == 1
    call = n.calls(runs)[0]
    ledger.complete_call(
        call["call_id"], input_tokens=17, output_tokens=23, cached_tokens=3, cost_nusd=n.COST
    )
    ledger.settle_turn_if_reconciled(call["turn_id"])
    # A completed call alone cannot authorize recovery of mismatched totals.
    with env.control.transaction() as db:
        db.execute(
            "UPDATE wb_agent_usage_ledger SET actual_tokens=39 WHERE turn_id=?", (call["turn_id"],)
        )
    assert n.wf.get(runs, run).json()["errorCode"] == "billing_unknown"
    assert n.attempts(runs)[0]["billing_state"] == "unknown_pending"
    with env.control.transaction() as db:
        db.execute(
            "UPDATE wb_agent_usage_ledger SET actual_tokens=40 WHERE turn_id=?", (call["turn_id"],)
        )
    for _ in range(3):
        final = n.wf.get(runs, run).json()
        diag = n.pins.call(runs, "GET", root).json()
        assert final["errorCode"] == diag["finish"] == "store_failed" and not final["nextStage"]
        assert diag["nextAction"] == "persist" and (diag["charsStored"] > 0) == (not legacy)
        assert (
            n.attempts(runs)[0]["billing_state"] == "settled"
            and n.attempts(runs)[0]["cost_units"] == n.COST
        )
        assert env.control.get_daily_usage_summary(n.OWNER) == dict(
            turns=1, tokens=40, cost_nusd=n.COST
        )
        assert env.control.site_budget.summary()["used"] == dict(tokens=40, cost_nusd=n.COST)
        assert len(go.calls) == 1

    with env.kb.connection(n.OWNER) as db:
        assert not db.execute(
            "SELECT 1 FROM research_stage_record WHERE record_kind='call_cursor'"
        ).fetchone()
    response = n.pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{run['id']}/resume",
        json=dict(expectedRevision=final["revision"], requestKey="never-redispatch"),
    )
    assert response.status_code == 409 and response.json()["detail"]["code"] == "run_not_resumable"
    assert len(go.calls) == 1
