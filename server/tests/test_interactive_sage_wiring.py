"""Exercise the production routes with either an isolated stub or a frozen wheel."""

import asyncio
import importlib.util
import os
import socket
import sqlite3
import sys
import threading
import time
import traceback
from uuid import uuid4

import httpx
import pytest
import test_agent_runtime_and_sse as harness
import test_phase2b_fault_matrix_e2e as host
import uvicorn
from test_agent_answer_contract import sse, usage_frame
from test_agent_runtime_and_sse import ORIGIN, OWNER, app_for, headers, reserve

from research_workbench.agent_runtime import interactive_adapter
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.interactive import InteractiveRuntime
from research_workbench.agent_runtime.interactive_adapter import ExecutorConfig
from research_workbench.agent_runtime.workers import ColdRetentionScheduler
from research_workbench.config import WorkbenchConfig

env = harness.env
templates = host.templates
worlds = host.worlds

STUB = r"""
import json,sys,base64
spec=json.loads(input())
print(json.dumps(dict(op="ready")))
sent=acked=peak=size=0
ended=False
for line in sys.stdin:
    cmd=json.loads(line)
    if cmd["op"]=="cancel": break
    if cmd["op"]=="input":
        frame=b": ping\n\n"
        if "event" in cmd:
            body=base64.b64decode(cmd["data"])
            obj=json.loads(body)
            frame=("id: %s:%s\nevent: %s\ndata: "%(obj["turnId"],obj["seq"],cmd["event"])).encode()+body+b"\n\n"
        data=base64.b64encode(frame).decode()
        print(json.dumps(dict(op="frame",seq=sent,data=data)))
        sent+=1
        peak=max(peak,sent-acked)
        size=max(size,len(base64.b64decode(data)))
    elif cmd["op"]=="ack": acked+=1
    else: ended=True
    if ended and acked==sent:
        print(json.dumps(dict(op="done",frames=sent,peak=peak,peak_bytes=size,build="stub")))
        break
"""


def test_default(env, monkeypatch):
    monkeypatch.delenv("WB_CHAT_EXECUTOR", raising=False)
    assert ExecutorConfig.from_env().executor == "python"
    assert importlib.util.find_spec("isage") is None and "sage" not in sys.modules
    monkeypatch.setenv("WB_CHAT_EXECUTOR", "unknown")
    with pytest.raises(ValueError, match="WB_CHAT_EXECUTOR"):
        ExecutorConfig.from_env()
    monkeypatch.delenv("WB_CHAT_EXECUTOR")

    async def unexpected(*args, **kwargs):
        pytest.fail("subprocess")

    monkeypatch.setattr(asyncio, "create_subprocess_exec", unexpected)
    row = reserve(env)
    app, service = app_for(env)

    async def check():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
        ) as client:
            response = await client.get(f"/api/agent/turns/{row['turn_id']}/events")
            assert "event: turn.completed" in response.text
        await service.aclose()

    asyncio.run(check())


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    executable = os.environ.get("PR3_REAL_PYTHON")
    if not executable:
        stub = tmp_path / "stub.py"
        stub.write_text(STUB)
        monkeypatch.setattr(interactive_adapter, "_WORKER", stub)
    monkeypatch.setenv("WB_CHAT_EXECUTOR", "sage")
    monkeypatch.setenv("WB_SAGE_EXECUTION_PYTHON", executable or sys.executable)
    children = []
    spawn = asyncio.create_subprocess_exec

    async def start(*args, **kwargs):
        process = await spawn(*args, **kwargs)
        children.append(process)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", start)
    yield children
    assert children and all(p.returncode is not None for p in children)
    if os.name == "posix":
        for process in children:
            with pytest.raises(ChildProcessError):
                os.waitpid(process.pid, os.WNOHANG)
    assert "sage" not in sys.modules


@pytest.mark.parametrize(
    "scan", [None, "empty", "archive"], ids=["routes", "empty-scan", "archive"]
)
def test_http(env, isolated, monkeypatch, scan):
    resume = asyncio.Event()
    if scan == "archive":
        expired = env.kb.create_session(OWNER, now=env.clock() - 365 * 86400)
    scheduler = ColdRetentionScheduler(
        WorkbenchConfig(ORIGIN, env.kb.data_dir, minimum_free_bytes=0), env.kb, clock=env.clock
    )
    stopped = asyncio.Event()
    stopped_at = []

    async def answer(query, **kwargs):
        try:
            for i in range(16):
                yield {"text": f"offline-{i}", "paragraphIndex": 0}
                if query == "hold":
                    await resume.wait()
        finally:
            stopped_at.append(time.monotonic())
            stopped.set()

    from fastapi import FastAPI

    from research_workbench.agent_runtime import build_agent_runtime_router
    from research_workbench.auth.models import AuthConfig
    from research_workbench.local_files.api import build_local_files_router

    app = FastAPI()
    shared = dict(
        member_dependency=lambda: env.members[OWNER],
        control_store=env.control,
        kb_store=env.kb,
        clock=env.clock,
    )
    router = build_agent_runtime_router(
        **shared,
        research_store=env.research,
        auth_config=AuthConfig(ORIGIN),
        heartbeat_seconds=0.2,
        answer_generator=answer,
    )
    service = router.service
    app.include_router(router)
    app.include_router(
        build_local_files_router(**shared, runtime_router=router, tree_cache=service.tree_cache)
    )
    file_id = str(uuid4())
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO local_files(file_id,filename,format,byte_length,sha256,state,phase,created_at,updated_at) VALUES(?, 'offline.pdf','pdf',1,?,'ready','ready',?,?)",
            (file_id, "0" * 64, env.clock(), env.clock()),
        )
    env.kb.pool.evict(OWNER)
    frames = []
    stats = []
    admitted = []
    commits = []
    sql = set()
    original = sqlite3.connect

    counts = dict(connect=0, execute=0, close=0)

    def observe_sql(kind):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[kind] += 1
        sql.add(tuple((f.name, f.lineno) for f in traceback.extract_stack()[-9:-1]))

    class Connection(sqlite3.Connection):
        def close(self):
            observe_sql("close")
            return super().close()

    def connect(*args, **kwargs):
        observe_sql("connect")
        kwargs.setdefault("factory", Connection)
        db = original(*args, **kwargs)

        def trace(statement):
            observe_sql("execute")

        db.set_trace_callback(trace)
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)

    async def application(scope, receive, send):
        async def record(message):
            if scope["path"].endswith("/events") and message.get("body"):
                await asyncio.sleep(0.025)
                await send(message)
                frames.append((time.monotonic(), len(message["body"])))
                return
            await send(message)

        await app(scope, receive, record)

    async def scenario():
        runtime = InteractiveRuntime(service, ExecutorConfig.from_env())
        execute = runtime.adapter.run

        async def capture(*args, **kwargs):
            stats.append(await execute(*args, **kwargs))

        runtime.adapter.run = capture
        revoke = runtime.gate.revoke_owner

        def observe(owner, *, reason, commit):
            async def wrapped():
                admitted.append(time.monotonic())
                await commit()
                commits.append(time.monotonic())

            return revoke(owner, reason=reason, commit=wrapped)

        runtime.gate.revoke_owner = observe
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(
            uvicorn.Config(application, lifespan="off", ws="none", log_level="error")
        )
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            while not server.started:
                if serving.done():
                    await serving
                await asyncio.sleep(0.01)
            async with httpx.AsyncClient(
                base_url=f"http://127.0.0.1:{port}",
                headers=headers(env),
                timeout=15,
                trust_env=False,
            ) as client:

                async def turn(message):
                    session = await client.post("/api/agent/sessions", json={})
                    assert session.status_code == 201, session.text
                    sid = session.json()["sessionId"]
                    response = await client.post(
                        f"/api/agent/sessions/{sid}/turns",
                        headers={"Idempotency-Key": str(uuid4())},
                        json={"message": message},
                    )
                    assert response.status_code == 201, response.text
                    return sid, response.json()["eventsUrl"]

                if scan is None:
                    listed = await client.get("/api/agent/local-files")
                    assert listed.status_code == 200, listed.text
                    bound = await client.post(
                        f"/api/agent/local-files/{file_id}/bindings", json={"scope": "global"}
                    )
                    assert bound.status_code == 200, bound.text
                    assert counts == dict(connect=0, execute=0, close=0), sql
                    _, url = await turn("regular")
                    async with client.stream("GET", url) as response:
                        assert response.status_code == 200
                        chunks = []
                        async for chunk in response.aiter_bytes():
                            chunks.append(chunk)
                            await asyncio.sleep(0.04)
                    content = b"".join(chunks)
                    assert b"event: turn.completed" in content and b"offline-15" in content
                    assert 0 < stats[0].peak <= 8
                    assert service.tree_cache.has_owner_entries(OWNER)
                    print("Execution", stats[0])
                for action in (scan,) if scan else ("file", "session", "disconnect"):
                    stopped.clear()
                    sid, url = await turn("hold")
                    async with client.stream("GET", url) as stream:
                        lines = stream.aiter_lines()
                        async for line in lines:
                            if "offline-0" in line:
                                break
                        else:
                            pytest.fail("missing delta")
                        began = time.monotonic()
                        if scan:
                            assert service.tree_cache.has_owner_entries(OWNER)
                            await asyncio.to_thread(scheduler.run_once)
                            receipt = time.monotonic()
                            health = scheduler.health()
                            print(scan, health)
                            assert health["owners_scanned_total"] >= 1
                            assert health["consecutive_failures"] == 0
                            assert health["sessions_archived_total"] == int(scan == "archive")
                            if scan == "empty":
                                assert not admitted and not stopped.is_set()
                                assert runtime.gate.snapshot_metrics()["active_streams"] == 1
                                assert service.tree_cache.has_owner_entries(OWNER)
                                resume.set()
                                tail = "\n".join([line async for line in lines])
                                assert "offline-15" in tail and "event: turn.completed" in tail
                                continue

                            def archived():
                                with env.kb.existing_readonly_connection(OWNER) as db:
                                    return db.execute(
                                        "SELECT archived_at FROM agent_sessions WHERE session_id=?",
                                        (expired,),
                                    ).fetchone()[0]

                            assert await asyncio.to_thread(archived) == env.clock()
                        elif action != "disconnect":
                            path = (
                                f"/api/agent/local-files/{file_id}"
                                if action == "file"
                                else f"/api/agent/sessions/{sid}"
                            )
                            deleted = await client.delete(path)
                            assert deleted.status_code == 200, deleted.text
                            receipt = time.monotonic()
                        if action != "disconnect":
                            assert commits and began < admitted[-1] <= commits[-1] <= receipt
                            assert not service.tree_cache.has_owner_entries(OWNER)
                    async with asyncio.timeout(3):
                        await stopped.wait()
                        while (
                            isolated[-1].returncode is None
                            or runtime.gate.snapshot_metrics()["active_streams"]
                        ):
                            await asyncio.sleep(0.001)
                    print(
                        action,
                        "upstream",
                        round((stopped_at[-1] - began) * 1000, 2),
                        "ms",
                        "reaped",
                        round((time.monotonic() - began) * 1000, 2),
                        "ms",
                    )
                    if action != "disconnect":
                        assert not [n for t, n in frames if t >= admitted[-1]]
                        print("after commit/receipt 0 frames 0 bytes")
                print("WAL", runtime.gate.snapshot_metrics())
        finally:
            server.should_exit = True
            await serving
            sock.close()
            await runtime.aclose()
            await service.aclose()
            assert not runtime.gate.snapshot_metrics()["background"]
            print("loop SQL", counts, list(sql)[:10])
            assert not [
                t
                for t in threading.enumerate()
                if t.name.startswith(("tree-build", "tree-maintenance"))
            ]
        assert not sql

    asyncio.run(asyncio.wait_for(scenario(), 90))


def test_cold_repair_and_report_admission(env, monkeypatch):
    from research_workbench.agent_storage import (
        apply_report_cold_archive,
        archive_inactive_sessions,
    )

    report = str(uuid4())
    cutoff = env.clock() + 60
    env.kb.upsert_kb_source(OWNER, report, readable_until=cutoff)
    _, service = app_for(env)
    directory = env.kb.data_dir / "private-agents" / OWNER / "cold" / "sessions" / "2026-11"
    for folder in (directory.parent.parent, directory.parent, directory):
        folder.mkdir(mode=0o700, exist_ok=True)
    orphan = directory / f"{uuid4()}.jsonl.gz"
    orphan.touch(mode=0o600)

    async def scenario():
        runtime = InteractiveRuntime(service, ExecutorConfig(executor="sage"))
        revoke = runtime.gate.revoke_owner
        calls = []

        def observe(owner, **kwargs):
            calls.append((owner, orphan.exists()))
            return revoke(owner, **kwargs)

        monkeypatch.setattr(runtime.gate, "revoke_owner", observe)
        try:
            assert await asyncio.to_thread(archive_inactive_sessions, env.kb, OWNER) == 0
            assert calls == [(OWNER, True)] and not orphan.exists()
            assert await asyncio.to_thread(archive_inactive_sessions, env.kb, OWNER) == 0
            assert not await asyncio.to_thread(apply_report_cold_archive, env.kb, OWNER, report)
            assert len(calls) == 1
            assert await asyncio.to_thread(
                apply_report_cold_archive, env.kb, OWNER, report, now=cutoff
            )
            assert calls == [(OWNER, True), (OWNER, False)]
        finally:
            await runtime.aclose()
            await service.aclose()

    asyncio.run(scenario())


def test_host_lifespan_and_offline_transport(isolated, worlds):
    requests = []

    def respond(request):
        requests.append(request.method)
        return httpx.Response(
            200,
            content=sse(
                dict(choices=[dict(delta={"content": "offline transport"}, finish_reason="stop")]),
                usage_frame(reasoning=0),
            ),
            headers={"content-type": "text/event-stream"},
        )

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="offline"), transport=httpx.MockTransport(respond)
    )
    try:
        website = worlds(agent_answer_generator=build_answer_generator(client))
        assert website.app.state.chat_executor == "sage"
        turn = website.reserve()
        response = website.request("GET", turn["eventsUrl"])
        assert "event: turn.completed" in response.text, (
            response.text,
            website.app.state.interactive.gate.snapshot_metrics(),
        )
        assert requests == ["POST"] and "offline transport" in response.text
        health = website.request("GET", "/api/admin/workers/health", owner=host.ADMIN)
        assert health.json()["chat_executor"] == "sage"
        assert os.environ["WB_SAGE_EXECUTION_PYTHON"] not in health.text
        assert (
            website.request("DELETE", f"/api/agent/sessions/{website.session}").status_code == 200
        )
    finally:
        asyncio.run(client.aclose())


def test_four_private_databases(env, isolated):
    from fastapi import FastAPI, Request

    from research_workbench.agent_runtime import build_agent_runtime_router
    from research_workbench.auth.models import AuthConfig

    with env.control.transaction() as db:
        db.execute("UPDATE wb_auth_members SET role='researcher' WHERE role='viewer'")
    rows = {owner: reserve(env, owner=owner) for owner in env.members}

    def member(request: Request):
        return next(
            env.members[o]
            for o, token in env.tokens.items()
            if token == request.cookies["__Host-workbench_session"]
        )

    async def answer(context, **kwargs):
        yield context.owner_user_id

    app = FastAPI()
    router = build_agent_runtime_router(
        member_dependency=member,
        control_store=env.control,
        kb_store=env.kb,
        research_store=env.research,
        auth_config=AuthConfig(ORIGIN),
        clock=env.clock,
        answer_generator=answer,
    )
    app.include_router(router)

    async def scenario():
        service = router.service
        runtime = InteractiveRuntime(service, ExecutorConfig.from_env())

        async def check(owner, row):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env, owner)
            ) as client:
                path = f"/api/agent/turns/{row['turn_id']}/events"
                response = await client.get(path)
                assert "event: turn.completed" in response.text and owner in response.text, (
                    response.text
                )
                assert all(other not in response.text for other in rows if other != owner)
                wrong = next(other for other in rows if other != owner)
                assert (await client.get(path, headers=headers(env, wrong))).status_code == 404

        try:
            await asyncio.gather(*(check(o, r) for o, r in rows.items()))
            assert runtime.cache.snapshot_metrics().entry_count == 4
        finally:
            await runtime.aclose()
            await service.aclose()

    asyncio.run(scenario())


def test_hot_lease_and_external_wal(env, monkeypatch):
    from research_workbench.agent_runtime.engine import SkillContext

    row = reserve(env)
    _, service = app_for(env)

    async def scenario():
        runtime = InteractiveRuntime(service, ExecutorConfig(executor="sage"))
        state = await service.load_state(OWNER, row["turn_id"])
        context = SkillContext(service.skills, state)

        async def search(*args):
            return True

        monkeypatch.setattr(service.skills, "_search_tree", search)
        try:
            for _ in range(2):
                assert await service.skills._interactive_search(context, "offline")
            metrics = runtime.cache.snapshot_metrics()
            assert (metrics.misses, metrics.hits) == (1, 1)

            started = asyncio.Event()

            async def blocked(write):
                started.set()
                await asyncio.Event().wait()

            async def unexpected(frame):
                pytest.fail("unexpected output")

            task = asyncio.create_task(runtime.gate.run(OWNER, "test", "wal", blocked, unexpected))
            await asyncio.wait_for(started.wait(), 2)

            def revoke():
                with env.kb.transaction(OWNER) as db:
                    db.execute(
                        "INSERT INTO kb_tombstones VALUES('session',?,1,1,?)",
                        (state.session_id, env.clock()),
                    )

            await asyncio.to_thread(revoke)
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 2)
            async with asyncio.timeout(2):
                while service.tree_cache.has_owner_entries(OWNER):
                    await asyncio.sleep(0.01)
            assert runtime.gate.snapshot_metrics()["wal_checks"] > 0
        finally:
            await runtime.aclose()
            await service.aclose()

    asyncio.run(scenario())


def test_startup_rejects_invalid_mode(worlds, monkeypatch):
    monkeypatch.setenv("WB_CHAT_EXECUTOR", "invalid")
    with pytest.raises(ValueError, match="WB_CHAT_EXECUTOR"):
        worlds()
