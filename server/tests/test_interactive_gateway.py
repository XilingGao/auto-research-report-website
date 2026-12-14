"""Offline control plane tests. No SAGE installation or model access required."""

import asyncio
import os
import sqlite3
import sys
import threading
import time
from collections import Counter
from contextlib import closing
from dataclasses import replace

import pytest

from research_workbench.agent_runtime import interactive_adapter as adapter
from research_workbench.agent_runtime.interactive_adapter import (
    ExecutionError,
    ExecutorConfig,
    InteractiveAdapter,
)
from research_workbench.agent_runtime.interactive_gateway import (
    InteractiveRevocationGate,
    RevokedError,
)
from research_workbench.agent_storage.user_kb_store import KB_DDL
from research_workbench.retrieval.interactive_cache import (
    InteractiveTreeCacheCoordinator,
    InteractiveTreeKey,
)
from research_workbench.retrieval.tree_builder import build_report_tree


def databases(root, owners="a"):
    def resolve(owner):
        return root / f"agent_kb_{owner}.sqlite3"

    for owner in owners:
        with closing(sqlite3.connect(resolve(owner))) as db, db:
            assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
            db.executescript(KB_DDL)
            db.execute("INSERT INTO agent_kb_meta VALUES(1,?,1,1,0)", (owner,))
            db.execute(
                "INSERT INTO kb_sources(source_key,source_id,source_type,state,created_at,updated_at) VALUES('key','id','local_file','ready',1,1)"
            )
    return resolve


def delete_source(path):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("DELETE FROM kb_sources")


async def unexpected(*args):
    pytest.fail("unexpected invocation")


def test_native_default(monkeypatch):
    monkeypatch.delenv("WB_CHAT_EXECUTOR", raising=False)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", unexpected)
    assert ExecutorConfig.from_env().executor == "python"
    frames = []

    async def native(send):
        await send(b"hello")

    async def send(frame):
        frames.append(frame)

    asyncio.run(InteractiveAdapter().run(native, send))
    assert frames == [b"hello"]
    assert not {"sage", "isage"}.intersection(sys.modules)


@pytest.mark.parametrize(
    "key,value",
    [
        ("WB_CHAT_EXECUTOR", "SAGE"),
        ("WB_CHAT_EXECUTOR", ""),
        ("WB_SAGE_EXECUTION_PYTHON", " "),
        ("WB_CHAT_MAX_IN_FLIGHT", "9"),
        ("WB_CHAT_MAX_IN_FLIGHT", "0"),
        ("WB_CHAT_MAX_BYTES", "-1"),
        ("WB_CHAT_IO_TIMEOUT", "nan"),
        ("WB_CHAT_CLOSE_TIMEOUT", "infinity"),
        ("WB_CHAT_IO_TIMEOUT", "oops"),
    ],
)
def test_bad_config(key, value):
    with pytest.raises(ValueError, match=key):
        ExecutorConfig.from_env({key: value})


def test_three_sessions_fenced_before_commit(tmp_path):
    resolve = databases(tmp_path)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve)
        key = InteractiveTreeKey("a", "owner", None, 1, "v", "visible")
        async with cache.acquire(
            key,
            lambda: build_report_tree({"sections": [{"title": "t", "body": "b"}]}, report_id="r"),
        ):
            pass
        assert cache.snapshot_metrics().entry_count == 1
        started = asyncio.Event()
        release = asyncio.Event()
        writes = []
        aborted = []
        in_flight = []
        commits = []

        async def send(frame):
            if frame == b"initial":
                writes.append(frame)
                return
            try:
                in_flight.append(frame)
                if len(in_flight) == 3:
                    started.set()
                await asyncio.Future()
            except asyncio.CancelledError:
                aborted.append(frame)
                await release.wait()
                writes.append(frame)  # a transport already committed to finishing

        async def produce(send):
            await send(b"initial")
            with pytest.raises(asyncio.CancelledError):
                await send(b"in flight")
            with pytest.raises(RevokedError):
                await send(b"late")

        async def commit():
            await asyncio.to_thread(delete_source, resolve("a"))
            commits.append(len(writes))

        tasks = [
            asyncio.create_task(gate.run("a", str(i), "stream", produce, send)) for i in range(3)
        ]
        await asyncio.wait_for(started.wait(), 2)
        receipt = gate.revoke_owner("a", commit=commit)
        with pytest.raises(RevokedError):
            await gate.run("a", "new", "s", unexpected, unexpected)
        async with asyncio.timeout(2):
            while len(aborted) < 3:
                await asyncio.sleep(0)
        assert len(aborted) == 3 and not commits and not receipt.done()
        release.set()
        assert await receipt == 1
        at_receipt = len(writes)
        await asyncio.gather(*tasks)
        assert commits == [6]
        for boundary in [commits[0], at_receipt]:
            assert (len(writes[boundary:]), len(b"".join(writes[boundary:]))) == (0, 0)
        async with asyncio.timeout(2):
            while cache.snapshot_metrics().entry_count:
                await asyncio.sleep(0.001)
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


def test_timeout_is_closed_and_commits_serialize(tmp_path):
    resolve = databases(tmp_path)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve, abort_timeout=0.03)
        active = asyncio.Event()
        resume = asyncio.Event()
        commits = []

        async def produce(send):
            await send(b"held")

        async def send(frame):
            active.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                await resume.wait()

        task = asyncio.create_task(gate.run("a", "s", "t", produce, send))
        await asyncio.wait_for(active.wait(), 2)
        with pytest.raises(TimeoutError):
            await gate.revoke_owner("a", commit=unexpected)
        with pytest.raises(RevokedError):
            gate.reopen("a", 1)
        resume.set()
        with pytest.raises(asyncio.CancelledError):
            await task

        async def commit(n):
            commits.append(n)
            await asyncio.sleep(0.005)
            commits.append(n)

        first = gate.revoke_owner("a", commit=lambda: commit(2))
        second = gate.revoke_owner("a", commit=lambda: commit(3))
        first.cancel()
        assert await second == 3 and commits == [2, 2, 3, 3]
        with pytest.raises(RevokedError):
            gate.reopen("a", 2)
        gate.reopen("a", 3)
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


def test_four_wal_owners_and_idle_sql(tmp_path, monkeypatch):
    resolve = databases(tmp_path, "abcd")
    connect = sqlite3.connect
    loop_thread = threading.get_ident()
    calls = Counter()
    on_loop = Counter()

    def record(action):
        calls[action] += 1
        if threading.get_ident() == loop_thread:
            on_loop[action] += 1

    class DB(sqlite3.Connection):
        def close(self):
            record("close")
            super().close()

    def tracked(*args, **kwargs):
        record("connect")
        db = connect(*args, factory=DB, **kwargs)
        db.set_trace_callback(lambda sql: record("execute"))
        return db

    monkeypatch.setattr(sqlite3, "connect", tracked)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve, poll_interval=0.025)
        await asyncio.sleep(0.06)
        assert not calls
        frames = {owner: [] for owner in "abcd"}

        async def stream(owner):
            async def produce(send):
                for n in range(60):
                    await send(bytes([n]))
                    await asyncio.sleep(0.004)

            async def send(data):
                frames[owner].append(data)

            await gate.run(owner, "same", "same", produce, send)

        tasks = [asyncio.create_task(stream(owner)) for owner in frames]
        async with asyncio.timeout(3):
            while not all(frames.values()):
                await asyncio.sleep(0.001)
            start = time.perf_counter()
            await asyncio.to_thread(delete_source, resolve("a"))
            with pytest.raises(asyncio.CancelledError):
                await tasks[0]
            elapsed = time.perf_counter() - start
            print(f"WAL {elapsed * 1000:.3f} ms")
            assert elapsed < 0.15 and len(frames["a"]) < 60
            await asyncio.gather(*tasks[1:])
            assert all(b"".join(frames[o]) == bytes(range(60)) for o in "bcd")
            while gate.snapshot_metrics()["background"]:
                await asyncio.sleep(0.001)
        assert gate.snapshot_metrics()["generations"] == {"a": 1}
        assert gate.snapshot_metrics()["wal_checks"] > 0
        before = calls.copy()
        await asyncio.sleep(0.08)
        assert calls == before
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())
    assert not on_loop and calls["connect"] == calls["close"] == 5 and calls["execute"] > 5


def test_reopened_owners_released_after_streams(tmp_path):
    owners = [f"user{i}" for i in range(50)]
    resolve = databases(tmp_path, owners)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve)
        frames = []

        async def produce(send):
            await send(b"ok")

        async def collect(frame):
            frames.append(frame)

        for owner in owners:
            gate.reopen(owner, await gate.revoke_owner(owner))
            await gate.run(owner, "session", "stream", produce, collect)

        async with asyncio.timeout(3):
            while gate.snapshot_metrics()["background"]:
                await asyncio.sleep(0.001)
        assert frames == [b"ok"] * 50
        assert gate.snapshot_metrics()["generations"] == {}
        assert gate.snapshot_metrics()["failures"] == 0
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


def test_thousand_idle_reopens_release_immediately(tmp_path):
    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, databases(tmp_path, ()))
        previous = 0
        for i in range(1000):
            owner = f"user{i}"
            receipt = await gate.revoke_owner(owner)
            assert receipt > previous
            previous = receipt
            gate.reopen(owner, receipt)
            assert gate.snapshot_metrics()["generations"] == {}
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


def test_stale_receipt_after_release_cannot_reopen_blocked_owner(tmp_path):
    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, databases(tmp_path, ()))
        first = await gate.revoke_owner("a")
        gate.reopen("a", first)
        with pytest.raises(RevokedError):
            gate.reopen("a", first)
        assert gate.snapshot_metrics()["generations"] == {}
        second = await gate.revoke_owner("a")
        assert second > first
        with pytest.raises(RevokedError):
            gate.reopen("a", first)
        gate.reopen("b", await gate.revoke_owner("b"))
        assert gate.snapshot_metrics()["generations"] == {"a": second}
        with pytest.raises(RevokedError):
            await gate.run("a", "s", "t", unexpected, unexpected)
        gate.reopen("a", second)
        assert gate.snapshot_metrics()["generations"] == {}
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


def test_reopen_waits_for_last_overlapping_monitor_to_retire(tmp_path, monkeypatch):
    resolve = databases(tmp_path)
    release = threading.Event()
    closing_first = threading.Event()
    original = sqlite3.connect

    class SlowClose(sqlite3.Connection):
        def close(self):
            if not closing_first.is_set():
                closing_first.set()
                release.wait(5)
            super().close()

    def connect(*args, **kwargs):
        return original(*args, factory=SlowClose, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", connect)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve)

        async def empty(send):
            pass

        try:
            await gate.run("a", "s", "first", empty, unexpected)
            async with asyncio.timeout(2):
                while not closing_first.is_set():
                    await asyncio.sleep(0.001)
                await gate.run("a", "s", "second", empty, unexpected)
                while gate.snapshot_metrics()["background"] > 1:
                    await asyncio.sleep(0.001)
            receipt = await gate.revoke_owner("a")
            gate.reopen("a", receipt)
            assert gate.snapshot_metrics()["generations"] == {"a": receipt}
        finally:
            release.set()
            await gate.aclose()
            await cache.aclose()
        assert gate.snapshot_metrics()["generations"] == {}

    asyncio.run(scenario())


def test_stream_identity_and_close(tmp_path):
    resolve = databases(tmp_path)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve)
        active = asyncio.Event()
        stale = []

        async def hold(send):
            active.set()
            await asyncio.Future()

        async def save(send):
            stale.append(send)

        async def reuse(send):
            with pytest.raises(RevokedError):
                await stale[0](b"stale")
            with pytest.raises(RevokedError):
                await asyncio.create_task(send(b"untracked"))

        task = asyncio.create_task(gate.run("a", "s", "long", hold, unexpected))
        await asyncio.wait_for(active.wait(), 2)
        with pytest.raises(ValueError, match="duplicate"):
            await gate.run("a", "s", "long", unexpected, unexpected)
        await gate.run("a", "s", "short", save, unexpected)
        await gate.run("a", "s", "short", reuse, unexpected)
        await gate.aclose()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert gate.snapshot_metrics()["active_streams"] == 0
        assert gate.snapshot_metrics()["background"] == 0
        with pytest.raises(RuntimeError, match="closed"):
            await gate.run("a", "s", "new", unexpected, unexpected)
        await cache.aclose()

    asyncio.run(scenario())


def test_wrong_database_never_admitted(tmp_path):
    resolve = databases(tmp_path)

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, lambda owner: resolve("a"))
        with pytest.raises(asyncio.CancelledError):
            await gate.run("b", "s", "id", unexpected, unexpected)
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


STUB = r"""
import json,sys,os,time
start=json.loads(input())
mode=start["request"]
if mode=="timeout": time.sleep(60)
if mode=="crash": sys.exit(2)
if mode=="bad": print("[]");sys.exit()
if mode=="missing": print(json.dumps(dict(op="error",reason="missing isage")));sys.exit()
cap=start["capacity"]
sent=acked=0
while acked<32:
    while sent<32 and sent-acked<cap:
        print(json.dumps(dict(op="frame",seq=sent,data="eA==")))
        sent+=1
    cmd=json.loads(input())
    if cmd["op"]=="cancel":
        with open(mode,"w") as f: f.write(str(os.getpid()))
        sys.exit()
    assert cmd["op"]=="ack"
    acked+=1
print(json.dumps(dict(op="done",frames=sent,peak=cap,peak_bytes=cap,build="stub")))
"""


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    path = tmp_path / "worker.py"
    path.write_text(STUB)
    monkeypatch.setattr(adapter, "_WORKER", path)
    children = []
    create = asyncio.create_subprocess_exec

    async def spawn(*args, **kwargs):
        child = await create(*args, **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    yield InteractiveAdapter(ExecutorConfig(executor="sage"))
    for child in children:
        assert child.returncode is not None
        assert child.stdin.is_closing() and child.stdout.at_eof()
        if os.name == "posix":
            with pytest.raises(ChildProcessError):
                os.waitpid(child.pid, os.WNOHANG)


def test_cancel_reaches_worker_before_transport_drains(bridge, tmp_path):
    resolve = databases(tmp_path)
    marker = tmp_path / "cancel"

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        gate = InteractiveRevocationGate(cache, resolve, abort_timeout=2)
        active = asyncio.Event()
        release = asyncio.Event()

        async def produce(send):
            await bridge.run(unexpected, send, request=str(marker))

        async def send(frame):
            active.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                await release.wait()

        task = asyncio.create_task(gate.run("a", "s", "t", produce, send))
        await asyncio.wait_for(active.wait(), 3)
        receipt = gate.revoke_owner("a")
        async with asyncio.timeout(1):
            while not marker.exists():
                await asyncio.sleep(0.001)
        assert not receipt.done()
        release.set()
        assert await receipt == 1
        with pytest.raises(asyncio.CancelledError):
            await task
        await gate.aclose()
        await cache.aclose()

    asyncio.run(scenario())


def test_cancel_during_spawn(bridge, monkeypatch):
    async def scenario():
        created = asyncio.Event()
        release = asyncio.Event()
        spawn = asyncio.create_subprocess_exec

        async def delayed(*args, **kwargs):
            child = await spawn(*args, **kwargs)
            created.set()
            await release.wait()
            return child

        monkeypatch.setattr(asyncio, "create_subprocess_exec", delayed)
        task = asyncio.create_task(bridge.run(unexpected, unexpected))
        await asyncio.wait_for(created.wait(), 3)
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())


def test_slow_consumer_then_disconnect(bridge, tmp_path):
    async def scenario():
        before = asyncio.all_tasks()
        frames = []

        async def slow(frame):
            await asyncio.sleep(0.002)
            frames.append(frame)

        stats = await bridge.run(unexpected, slow)
        assert frames == [b"x"] * 32 and stats.peak == 8
        marker = tmp_path / "cancelled"
        active = asyncio.Event()

        async def held(frame):
            active.set()
            await asyncio.Future()

        task = asyncio.create_task(bridge.run(unexpected, held, request=str(marker)))
        await asyncio.wait_for(active.wait(), 3)
        start = time.perf_counter()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert time.perf_counter() - start < 0.5
        assert int(marker.read_text()) > 0
        assert asyncio.all_tasks() == before

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "mode,match",
    [
        ("missing", "missing isage"),
        ("timeout", "timed out"),
        ("crash", "exited"),
        ("bad", "invalid"),
    ],
)
def test_worker_errors_fail_closed(bridge, mode, match):
    cfg = replace(bridge.config, io_timeout=0.2, close_timeout=0.1)
    with pytest.raises(ExecutionError, match=match):
        asyncio.run(InteractiveAdapter(cfg).run(unexpected, unexpected, request=mode))
