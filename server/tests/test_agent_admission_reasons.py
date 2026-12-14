import asyncio
from uuid import uuid4

import httpx
import pytest
import test_agent_runtime_and_sse as h

from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.sse import AgentRuntimeError
from research_workbench.site_budget import SiteBudget

env = h.env


def create(client, session):
    return client.post(
        f"/api/agent/sessions/{session}/turns",
        json={"message": "explain request scheduling"},
        headers={"Idempotency-Key": str(uuid4())},
    )


@pytest.mark.parametrize(
    "active, expected", [(True, "active_execution_limit"), (False, "daily_quota_limit")]
)
def test_admission_429_names_the_blocking_resource(env, active, expected):
    h.limits(env, execution_limit=1, daily_turn_limit=2 if active else 1)
    a = h.reserve(env)
    env.control.mark_turn_running(a["turn_id"])
    if not active:
        h.terminal(env, a)
    app, _ = h.app_for(env)
    with h.OfflineClient(app, base_url=h.ORIGIN, headers=h.headers(env)) as client:
        before = client.get("/api/agent/usage").json()
        assert before["track2"]["used"]["activeExecutions"] == int(active)
        response = create(client, a["session_id"])
        assert response.status_code == 429
        assert response.json()["detail"]["code"] == "quota_exceeded"
        assert response.json()["detail"].get("reason") == expected, response.text
        assert client.get("/api/agent/usage").json() == before


@pytest.mark.parametrize(
    "budget,held",
    [
        ("daily_token_limit", {"reserved_tokens": 2}),
        ("daily_cost_nusd_limit", {"reserved_cost_nusd": 2}),
    ],
)
def test_daily_budget_precedes_concurrency_when_both_block(env, budget, held):
    h.limits(env, execution_limit=1, **{budget: 3})
    h.reserve(env, **held)
    with pytest.raises(AgentRuntimeError) as denied:
        h.reserve(env, **held)
    assert denied.value.detail["reason"] == "daily_quota_limit"


def test_terminal_pending_releases_slot_before_b_starts(env):
    h.limits(env, execution_limit=1)
    env.control.site_budget = SiteBudget(env.control)

    class InterruptedAnswer(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n'
            raise httpx.ReadTimeout("usage receipt never arrived")

    requests = []

    def upstream(request):
        requests.append(request)
        headers = {"content-type": "text/event-stream"}
        if len(requests) == 1:
            return httpx.Response(200, headers=headers, stream=InterruptedAnswer())
        return httpx.Response(
            200,
            headers=headers,
            content=(
                b'data: {"choices":[{"delta":{"content":"second answer"}}]}\n\n'
                b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
                b'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,'
                b'"opencode":{"billing_source":"go-plus","list_cost":"0.00001"}}}\n\n'
                b"data: [DONE]\n\n"
            ),
        )

    async def run():
        async with OpenAICompatibleAnswerLLMClient(
            AnswerLLMConfig(api_key="test"), transport=httpx.MockTransport(upstream)
        ) as provider:
            app, service = h.app_for(env, answer_generator=build_answer_generator(provider))
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=h.ORIGIN, headers=h.headers(env)
            ) as client:
                session = env.kb.create_session(h.OWNER, study_id=env.studies[h.OWNER])

                async def submit():
                    return await client.post(
                        f"/api/agent/sessions/{session}/turns",
                        json={"message": "explain request scheduling"},
                        headers={"Idempotency-Key": str(uuid4())},
                    )

                a = await submit()
                assert a.status_code == 201
                response = await client.post(a.json()["eventsUrl"])
                assert h.frames(response.content)[-1]["payload"] == {
                    "status": "failed",
                    "settlementState": "pending",
                }
                held = env.control.site_budget.summary()["reserved"]
                assert held["cost_nusd"] > 0
                assert (await client.get("/api/agent/usage")).json()["track2"]["used"][
                    "activeExecutions"
                ] == 0
                b = await submit()
                assert b.status_code == 201 and b.json()["turnId"] != a.json()["turnId"]
                assert (await client.get("/api/agent/usage")).json()["track2"]["used"][
                    "activeExecutions"
                ] == 1
                assert env.control.site_budget.summary()["reserved"] == held
                stream = await client.post(b.json()["eventsUrl"])
                assert stream.status_code == 200 and b"event: turn.started" in stream.content
                assert h.frames(stream.content)[-1]["payload"] == {
                    "status": "completed",
                    "settlementState": "settled",
                }
                assert len(requests) == 2
                assert env.control.site_budget.summary()["reserved"] == held
                with env.control.connection() as db:
                    call = db.execute(
                        "SELECT state FROM wb_agent_calls WHERE turn_id=?", (a.json()["turnId"],)
                    ).fetchone()
                    assert call["state"] == "sent_unknown"
            await service.aclose()

    asyncio.run(run())


def test_stream_burst_is_a_distinct_429(env):
    h.limits(env, burst_60s_limit=1)
    a = h.reserve(env)
    h.terminal(env, a)
    app, _ = h.app_for(env)
    path = f"/api/agent/turns/{a['turn_id']}/events"
    with h.OfflineClient(app, base_url=h.ORIGIN, headers=h.headers(env)) as client:
        assert client.post(path).status_code == 200
        blocked = client.post(path)
        assert blocked.status_code == 429 and blocked.json()["detail"]["code"] == "rate_limited"
        env.clock.now += 61
        assert client.post(path).status_code == 200
