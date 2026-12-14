"""Offline interleavings driven by explicit gates, with timeouts only as deadlock guards."""

import asyncio
import gc
import shutil
import sqlite3
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace

import pytest

from research_workbench.retrieval.decision_rag import LocalFTS5Index, SourceAccessPolicy
from research_workbench.retrieval.interactive_cache import (
    InteractiveTreeCacheCoordinator,
    InteractiveTreeKey,
    StaleTreeError,
)
from research_workbench.retrieval.tree_builder import build_report_tree
from research_workbench.retrieval.tree_cache import KBTreeCache, TreeCacheCapacityError

KEY = InteractiveTreeKey("alice", "project", "p", 1, "source-v1", "visible-v1")


def tree(text="needle"):
    return build_report_tree({"sections": [{"title": "Notes", "body": text}]}, report_id="r")


def unexpected():
    pytest.fail("unexpected build")


def test_busy_owner_does_not_block_other_owners_admission(monkeypatch, sqlite_probe):
    def scenario():
        native = KBTreeCache(max_bytes=1_300_000)

        def single_section(body="needle"):
            return build_report_tree({"sections": [{"title": "Hi", "body": body}]}, report_id="r")

        with native.acquire("a", 1, "source", single_section) as a:
            assert a.index.search("needle")
        with native.acquire("b", 1, "source", single_section) as b:
            assert b.size_bytes == a.size_bytes
        assert 580_000 < a.size_bytes < 610_000
        attempts = 0

        def busy():
            nonlocal attempts
            attempts += 1
            raise OSError("A busy")

        with monkeypatch.context() as patch:
            patch.setattr(a.index, "close", busy)
            with pytest.raises(OSError, match="A busy"):
                native.invalidate_owner("a")
            for i in range(3):
                builder = (lambda: single_section("citrus")) if not i else unexpected
                with native.acquire("c", 1, "source", builder) as c:
                    assert c.owner_id == "c" and c is not a and c is not b
                    assert c.index.search("citrus") and not c.index.search("needle")
                    assert not native.has_owner_entries("b")
                    assert native.stats()["live_bytes"] == a.size_bytes + c.size_bytes
                    assert native.stats()["peak_bytes"] <= native.max_bytes
                    assert a in native._pending_cleanup
            assert attempts == 2  # Original failure and one attempt during admission.
            assert native.stats()["evictions"] == 1
            assert len(sqlite_probe) == 2
            with pytest.raises(OSError, match="A busy"):
                native.retry_cleanup("a")
        native.retry_cleanup("a")
        assert not native.has_owner_entries("a")
        native.close()
        assert not native._pending_cleanup and not sqlite_probe and not native._charged()

    asyncio.run(asyncio.to_thread(scenario))


def test_scratch_reclamation_skips_failed_handles_once_per_reservation(monkeypatch, sqlite_probe):
    def scenario():
        native = KBTreeCache(max_bytes=1_300_000)
        calls = Counter()

        def busy(owner):
            calls[owner] += 1
            raise OSError(owner)

        with monkeypatch.context() as patch:
            for owner in ("a", "b"):
                with native.acquire(owner, 1, "source", tree) as entry:
                    patch.setattr(entry.index, "close", lambda owner=owner: busy(owner))
            with pytest.raises(TreeCacheCapacityError), native.reserve(native.max_bytes):
                pytest.fail("unclosed handles cannot be spent as free bytes")
            assert calls == {"a": 1, "b": 1}
            assert len(native._pending_cleanup) == len(sqlite_probe) == 2
            with (
                pytest.raises(TreeCacheCapacityError),
                native.acquire("c", 1, "source", unexpected),
            ):
                pytest.fail("expected capacity rejection before invoking the builder")
            assert calls == {"a": 2, "b": 2}
            with pytest.raises(ExceptionGroup) as errors:
                native.close()
            assert {str(error) for error in errors.value.exceptions} == {"a", "b"}
            assert native.stats()["reserved_bytes"] == 0
        native.close()
        assert not native._pending_cleanup and not native._charged() and not sqlite_probe

    asyncio.run(asyncio.to_thread(scenario))


@pytest.mark.parametrize("first_operation", ["close", "clear"])
@pytest.mark.parametrize("fail", [True, False])
def test_native_close_joins_in_progress_attempt(first_operation, fail, monkeypatch, sqlite_probe):
    native = KBTreeCache()
    entered, waiting, resume = threading.Event(), threading.Event(), threading.Event()
    attempts = 0
    physical_closes = 0

    def warm():
        with native.acquire("a", 1, "source", tree) as entry:
            return entry

    with ThreadPoolExecutor(2) as pool:
        entry = pool.submit(warm).result(10)
        close = entry.index.close

        def gated_close():
            nonlocal attempts, physical_closes
            attempts += 1
            assert not native._lock._is_owned()
            if attempts == 1:
                entered.set()
                assert resume.wait(10)
                if fail:
                    raise OSError("A busy")
            physical_closes += 1
            close()

        monkeypatch.setattr(entry.index, "close", gated_close)
        first = pool.submit(getattr(native, first_operation))
        try:
            assert entered.wait(10)
            with native.metadata():
                done = native._pending_cleanup[entry].attempt.done
            wait = done.wait

            def observed_wait():
                assert not native._lock._is_owned()
                waiting.set()
                assert wait(10)

            monkeypatch.setattr(done, "wait", observed_wait)
            second = pool.submit(native.close)
            assert waiting.wait(5)
            assert not second.done() and not first.done()
            assert native.stats()["current_bytes"] == entry.size_bytes
        finally:
            resume.set()
        for future in (first, second):
            if fail:
                with pytest.raises(OSError, match="A busy"):
                    future.result(10)
            else:
                assert future.result(10) is None
        assert attempts == 1
        if fail:
            assert entry in native._pending_cleanup and len(sqlite_probe) == 1
            assert native.stats()["current_bytes"] == entry.size_bytes
        pool.submit(native.close).result(10)
    assert attempts == 1 + int(fail) and physical_closes == 1
    assert not native._charged() and not native._pending_cleanup and not sqlite_probe


def test_reentrant_close_does_not_wait_for_its_own_attempt(monkeypatch, sqlite_probe):
    def scenario():
        native = KBTreeCache()
        with native.acquire("a", 1, "source", tree) as entry:
            close = entry.index.close

        def reenter():
            done = native._pending_cleanup[entry].attempt.done
            monkeypatch.setattr(done, "wait", unexpected)
            native.close()
            assert native.stats()["current_bytes"] == entry.size_bytes
            close()

        monkeypatch.setattr(entry.index, "close", reenter)
        native.close()
        assert not native._charged() and not native._pending_cleanup and not sqlite_probe

    asyncio.run(asyncio.to_thread(scenario))


def test_close_joins_last_release_detached_during_another_close(monkeypatch, sqlite_probe):
    native = KBTreeCache()
    first, last, waiting = (threading.Event() for _ in range(3))
    resume_first, resume_last = threading.Event(), threading.Event()

    def warm():
        with native.acquire("a", 1, "source", tree) as a:
            pass
        with native.acquire("b", 1, "source", tree) as b:
            pass
        return a, b

    with ThreadPoolExecutor(2) as pool:
        a, b = pool.submit(warm).result(10)
        lease = native.acquire_hot_lease("b", 1, "source")
        close_a = a.index.close

        def slow():
            first.set()
            assert resume_first.wait(10)
            close_a()

        def broken():
            last.set()
            assert resume_last.wait(10)
            raise OSError("last release failed")

        with monkeypatch.context() as patch:
            patch.setattr(a.index, "close", slow)
            patch.setattr(b.index, "close", broken)
            closing = pool.submit(native.close)
            try:
                assert first.wait(10)
                releasing = pool.submit(lease.release)
                assert last.wait(10)
                with native.metadata():
                    done = native._pending_cleanup[b].attempt.done
                wait = done.wait

                def observe():
                    waiting.set()
                    assert wait(10)

                patch.setattr(done, "wait", observe)
                resume_first.set()
                assert waiting.wait(5)
                assert not closing.done()
            finally:
                resume_first.set()
                resume_last.set()
            for future in (releasing, closing):
                with pytest.raises(OSError, match="last release failed"):
                    future.result(10)
        pool.submit(native.close).result(10)
    assert not native._pending_cleanup and not native._charged() and not sqlite_probe


async def read(cache, key=KEY, builder=tree):
    async with cache.acquire(key, builder) as entry:
        return entry


async def until(predicate):
    async with asyncio.timeout(10):
        while not predicate():
            await asyncio.sleep(0.001)


@pytest.fixture
def sqlite_probe(monkeypatch):
    """Track real sqlite handles and every statement, including implicit transactions."""
    main = threading.get_ident()
    calls = Counter()
    on_loop = Counter()
    handles = set()
    lock = threading.Lock()
    connect = sqlite3.connect

    def record(operation):
        with lock:
            calls[operation] += 1
            if threading.get_ident() == main:
                on_loop[operation] += 1

    class Connection(sqlite3.Connection):
        def close(self):
            record("close")
            super().close()
            with lock:
                handles.discard(self)

    def tracked(*args, **kwargs):
        record("connect")
        conn = connect(*args, factory=Connection, **kwargs)
        conn.set_trace_callback(lambda sql: record("execute"))
        with lock:
            handles.add(conn)
        return conn

    monkeypatch.setattr(sqlite3, "connect", tracked)
    yield handles
    assert not handles
    assert all(calls[name] for name in ("connect", "execute", "close"))
    assert not on_loop


def test_hot_acquire_and_release_bypass_two_blocked_workers(sqlite_probe):
    class GatedCache(KBTreeCache):
        def __init__(self):
            super().__init__()
            self.started = [threading.Event(), threading.Event()]
            self.resume = threading.Event()

        def acquire_guarded_lease(self, key, *args, **kwargs):
            if key[0] != KEY.owner_id:
                self.started[int(key[0])].set()
                assert self.resume.wait(10)
            return super().acquire_guarded_lease(key, *args, **kwargs)

    async def scenario():
        native = GatedCache()
        cache = InteractiveTreeCacheCoordinator(native)
        warm = await read(cache)
        tasks = [asyncio.create_task(read(cache, replace(KEY, owner_id=str(i)))) for i in range(2)]
        try:
            await until(lambda: all(event.is_set() for event in native.started))
            async with asyncio.timeout(1):
                assert await read(cache, builder=unexpected) is warm
                assert cache.snapshot_metrics().hits == 1
        finally:
            native.resume.set()
            await asyncio.gather(*tasks)
            await cache.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("budget", [8_000_000, 400_000])
def test_eight_waiters_share_one_build_including_disk_fallback(budget, sqlite_probe):
    async def scenario():
        native = KBTreeCache(max_bytes=budget)
        cache = InteractiveTreeCacheCoordinator(native)
        for group in range(1, 6):
            entered = asyncio.Event()
            resume = threading.Event()
            builds = 0
            holders = 0

            def build():
                nonlocal builds
                builds += 1
                assert resume.wait(10)
                return tree()

            async def reader():
                nonlocal holders
                async with cache.acquire(replace(KEY, generation=group), build) as entry:
                    holders += 1
                    if holders == 8:
                        entered.set()
                    await entered.wait()
                    return entry

            tasks = [asyncio.create_task(reader()) for _ in range(8)]
            await until(lambda: cache.snapshot_metrics().coalesced == 7 * group)
            resume.set()
            entries = await asyncio.wait_for(asyncio.gather(*tasks), 10)
            assert builds == 1
            assert all(entry is entries[0] for entry in entries)
            assert entries[0].users == cache.snapshot_metrics().active_leases == 0
            assert native.stats()["transient_bytes"] == 0
        assert cache.snapshot_metrics().misses == 40
        assert native.stats()["disk_fallbacks"] == (5 if budget == 400_000 else 0)
        await cache.aclose()

    asyncio.run(scenario())


def test_twenty_cancellations_do_not_cancel_invalidation(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        invalidate = native.invalidate_owner
        cache = InteractiveTreeCacheCoordinator(native)
        attempts = 0

        def flaky(owner):
            nonlocal attempts
            attempts += 1
            if attempts % 2:
                raise sqlite3.OperationalError("busy")
            invalidate(owner)

        monkeypatch.setattr(native, "invalidate_owner", flaky)
        for iteration in range(20):
            ready = asyncio.Event()

            async def reader():
                async with cache.acquire(KEY, tree):
                    ready.set()
                    await asyncio.Future()

            task = asyncio.create_task(reader())
            await asyncio.wait_for(ready.wait(), 10)
            assert cache.request_invalidation("alice", reason="logout") == iteration + 1
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            await until(lambda: not cache.snapshot_metrics().pending_invalidations)
            assert not native.has_owner_entries("alice")
            assert not sqlite_probe
        assert attempts == 40
        assert cache.snapshot_metrics().invalidation_retries == 20
        await cache.aclose()

    asyncio.run(scenario())


def test_ten_revocations_during_indexing_never_publish(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        index_tree = LocalFTS5Index.index_tree
        started = threading.Event()
        resume = threading.Event()

        def gated(index, *args, **kwargs):
            index_tree(index, *args, **kwargs)
            started.set()
            assert resume.wait(10)

        monkeypatch.setattr(LocalFTS5Index, "index_tree", gated)
        for group in range(10):
            key = replace(KEY, generation=group + 1)
            started.clear()
            resume.clear()
            tasks = [asyncio.create_task(read(cache, key)) for _ in range(2)]
            await until(started.is_set)
            assert len(sqlite_probe) == 1
            await asyncio.to_thread(cache.request_invalidation, "alice", reason="source changed")
            resume.set()
            for task in tasks:
                with pytest.raises(StaleTreeError):
                    await task
            assert not sqlite_probe
            assert native.stats()["entry_count"] == native.stats()["reserved_bytes"] == 0
            await until(lambda: not cache.snapshot_metrics().pending_invalidations)
            assert (await read(cache, key)).valid
            cache.request_invalidation("alice")
            await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        assert cache.snapshot_metrics().stale_discards == 10
        await cache.aclose()

    asyncio.run(scenario())


def test_revoke_after_publication_before_delivery_and_retry_incomplete_purge(sqlite_probe):
    class GatedDelivery(KBTreeCache):
        attempts = 0

        def acquire_guarded_lease(self, *args, **kwargs):
            seed = super().acquire_guarded_lease(*args, **kwargs)
            published.set()
            assert resume.wait(10)
            return seed

        def invalidate_owner(self, owner):
            self.attempts += 1
            if self.attempts > 1:
                super().invalidate_owner(owner)

    published = threading.Event()
    resume = threading.Event()

    async def scenario():
        native = GatedDelivery()
        cache = InteractiveTreeCacheCoordinator(native)
        task = asyncio.create_task(read(cache))
        await until(published.is_set)
        assert native.has_owner_entries("alice", valid_only=True)
        cache.request_invalidation("alice")
        await until(lambda: not native.has_owner_entries("alice", valid_only=True))
        assert cache.snapshot_metrics().pending_invalidations == 1
        resume.set()
        with pytest.raises(StaleTreeError):
            await task
        await cache.aclose()
        assert cache.snapshot_metrics().invalidation_retries == 1
        assert native.attempts == 2

    asyncio.run(scenario())


def test_cancel_first_waiter_and_fence_queued_owner_before_factory_runs(sqlite_probe):
    started = threading.Event()
    resume = threading.Event()

    def build():
        started.set()
        assert resume.wait(10)
        return tree()

    async def scenario():
        cache = InteractiveTreeCacheCoordinator(max_build_workers=1)
        leader = asyncio.create_task(read(cache, builder=build))
        await until(started.is_set)
        follower = asyncio.create_task(read(cache, builder=unexpected))
        queued = asyncio.create_task(read(cache, replace(KEY, owner_id="bob"), unexpected))
        await until(lambda: cache.snapshot_metrics().in_flight == 2)
        leader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await leader
        cache.request_invalidation("bob")
        resume.set()
        assert (await follower).valid
        with pytest.raises(StaleTreeError):
            await queued
        await cache.aclose()

    asyncio.run(scenario())


def test_four_private_wal_databases_and_per_read_policy(tmp_path, sqlite_probe):
    def update(owner, delete=False):
        with closing(sqlite3.connect(tmp_path / f"agent_kb_{owner}.sqlite3")) as db:
            assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
            if delete:
                db.execute("DELETE FROM docs")
            else:
                db.execute("CREATE TABLE docs(body TEXT)")
                db.execute("INSERT INTO docs VALUES (?)", (owner,))
            db.commit()

    def build(owner):
        with closing(sqlite3.connect(tmp_path / f"agent_kb_{owner}.sqlite3")) as db:
            return tree(" ".join(row[0] for row in db.execute("SELECT body FROM docs")))

    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        owners = ("alice", "bob", "carol", "dave")
        entries = {}
        for owner in owners:
            await asyncio.to_thread(update, owner)
            key = replace(KEY, owner_id=owner)
            entries[owner] = await read(cache, key, lambda: build(owner))
        await asyncio.to_thread(update, "alice", True)
        cache.request_invalidation("alice", reason="delete")
        await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        assert cache.snapshot_metrics().entry_count == 3
        for owner in owners:
            key = replace(KEY, owner_id=owner)
            async with cache.acquire(key, lambda: build(owner)) as entry:
                assert (entry is entries[owner]) == (owner != "alice")
                for query in owners:
                    assert bool(await asyncio.to_thread(entry.index.search, query)) == (
                        query == owner and owner != "alice"
                    )
                denied = SourceAccessPolicy(authorized_source_keys=frozenset())
                assert not await asyncio.to_thread(entry.index.search, owner, policy=denied)
        await cache.aclose()

    asyncio.run(scenario())


def test_all_partition_fields_isolate_and_failures_allow_retry(sqlite_probe):
    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        with pytest.raises(ValueError):
            await read(cache, builder=lambda: int("bad"))
        for key in (
            KEY,
            replace(KEY, scope="private"),
            replace(KEY, project_id=None),
            replace(KEY, generation=2),
            replace(KEY, source_version="v2"),
            replace(KEY, visibility_fingerprint="v2"),
        ):
            await read(cache, key)
        assert cache.snapshot_metrics().entry_count == 6
        await cache.aclose()

    asyncio.run(scenario())


def test_cancelled_waiters_and_close_leave_no_tasks_threads_or_pins(sqlite_probe):
    async def scenario():
        before = asyncio.all_tasks()
        for _ in range(5):
            cache = InteractiveTreeCacheCoordinator()
            gate = threading.Event()
            started = threading.Event()

            def build():
                started.set()
                assert gate.wait(10)
                return tree()

            async with cache.acquire(KEY, tree):
                task = asyncio.create_task(read(cache, replace(KEY, owner_id="bob"), build))
                await until(started.is_set)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                cache.request_invalidation("alice")
                assert cache.request_invalidation("alice") == 2
                with pytest.raises(StaleTreeError):
                    await read(cache)
                close = asyncio.create_task(cache.aclose())
                await asyncio.sleep(0)
                close.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await close
                gate.set()
            await asyncio.wait_for(cache.aclose(), 10)
            stats = cache.snapshot_metrics()
            assert (
                stats.active_leases
                == stats.entry_count
                == stats.in_flight
                == stats.pending_invalidations
                == 0
            )
            assert not sqlite_probe
            assert asyncio.all_tasks() == before
            assert not any(
                t.name.startswith(("tree-build", "tree-maintenance")) for t in threading.enumerate()
            )

    asyncio.run(scenario())


def assert_drained(cache, native, handles):
    stats = cache.snapshot_metrics()
    assert stats.entry_count == stats.active_leases == stats.in_flight == 0
    assert stats.pending_invalidations == 0
    assert not native._pending_cleanup and not native._transients
    assert not handles
    accounting = native.stats()
    assert accounting["current_bytes"] == accounting["transient_bytes"] == 0
    assert accounting["live_bytes"] == accounting["reserved_bytes"] == 0


def test_blocked_close_keeps_charge_without_stalling_other_owner_or_loop(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        a = await read(cache)
        bob = replace(KEY, owner_id="bob")
        b = await read(cache, bob)
        started, resume = threading.Event(), threading.Event()
        close = a.index.close

        def slow_close():
            started.set()
            assert resume.wait(5)
            close()

        monkeypatch.setattr(a.index, "close", slow_close)
        cache.request_invalidation("alice")
        try:
            await until(started.is_set)
            start = time.perf_counter()
            heartbeat = asyncio.Event()
            asyncio.get_running_loop().call_soon(heartbeat.set)
            async with cache.acquire(bob, unexpected) as hit:
                elapsed = time.perf_counter() - start
                assert hit is b
                await heartbeat.wait()
                pulse = time.perf_counter() - start
                assert native.has_owner_entries("alice")
                assert not native.has_owner_entries("alice", valid_only=True)
                assert native.stats()["current_bytes"] == a.size_bytes + b.size_bytes
                assert cache.snapshot_metrics().pending_invalidations == 1
                await asyncio.sleep(0.25)
                assert not resume.is_set() and a in native._pending_cleanup
                print(f"hot_ms={elapsed * 1000:.4f} heartbeat_ms={pulse * 1000:.4f}")
                assert elapsed < 0.1 and pulse < 0.15
                resume.set()
        finally:
            resume.set()
            await cache.aclose()
        assert_drained(cache, native, sqlite_probe)

    asyncio.run(scenario())


def test_failed_memory_close_is_still_charged_and_retried(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        entry = await read(cache)
        close = entry.index.close
        attempts = 0

        def flaky():
            nonlocal attempts
            attempts += 1
            assert entry.users == 0
            assert entry in native._pending_cleanup
            assert native.stats()["current_bytes"] == entry.size_bytes
            assert native.has_owner_entries("alice") and len(sqlite_probe) == 1
            if attempts == 1:
                raise OSError("temporary close failure")
            close()

        monkeypatch.setattr(entry.index, "close", flaky)
        cache.request_invalidation("alice")
        await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        assert attempts == 2 and cache.snapshot_metrics().invalidation_retries == 1
        assert_drained(cache, native, sqlite_probe)
        await cache.aclose()

    asyncio.run(scenario())


def test_discard_failure_after_purge_remains_charged_until_retry(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        indexed, purged, resume = threading.Event(), threading.Event(), threading.Event()
        index_tree = LocalFTS5Index.index_tree
        invalidate = native.invalidate_owner
        close = LocalFTS5Index.close
        attempts = 0

        def gated(index, *args, **kwargs):
            index_tree(index, *args, **kwargs)
            indexed.set()
            assert resume.wait(10)

        def purge(owner):
            invalidate(owner)
            purged.set()

        def flaky(index):
            nonlocal attempts
            attempts += 1
            assert native.stats()["reserved_bytes"] > 0
            assert native.has_owner_entries("alice")
            if attempts == 1:
                raise OSError("discard failed")
            close(index)

        monkeypatch.setattr(LocalFTS5Index, "index_tree", gated)
        monkeypatch.setattr(LocalFTS5Index, "close", flaky)
        monkeypatch.setattr(native, "invalidate_owner", purge)
        task = asyncio.create_task(read(cache))
        await until(indexed.is_set)
        cache.request_invalidation("alice")
        await until(purged.is_set)
        resume.set()
        with pytest.raises(OSError, match="discard failed"):
            await task
        await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        assert attempts == 2
        assert_drained(cache, native, sqlite_probe)
        await cache.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("abandon", [False, True])
def test_disk_cleanup_retries_only_unfinished_step(monkeypatch, sqlite_probe, abandon):
    async def scenario():
        native = KBTreeCache(max_bytes=400_000)
        cache = InteractiveTreeCacheCoordinator(native)
        errors = []
        asyncio.get_running_loop().set_exception_handler(lambda loop, ctx: errors.append(ctx))
        started, resume = threading.Event(), threading.Event()
        original = shutil.rmtree
        paths = []
        closed = []
        close = LocalFTS5Index.close

        def counted(index):
            closed.append(index)
            close(index)

        def flaky(path):
            paths.append(path)
            assert not sqlite_probe
            assert len(closed) == 1 and path.exists()
            assert native.stats()["transient_bytes"] > 0
            assert native.has_owner_entries("alice")
            if len(paths) == 1:
                raise PermissionError("directory temporarily busy")
            original(path)

        def build():
            started.set()
            assert resume.wait(10)
            return tree()

        monkeypatch.setattr(LocalFTS5Index, "close", counted)
        monkeypatch.setattr(shutil, "rmtree", flaky)
        task = asyncio.create_task(read(cache, builder=build))
        await until(started.is_set)
        if abandon:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        resume.set()
        if not abandon:
            entry = await task
            assert entry.users == 0
        await until(lambda: len(paths) == 2 and native.stats()["live_bytes"] == 0)
        await cache.aclose()
        assert paths[0] == paths[1] and not paths[0].exists()
        assert len(closed) == 1
        assert_drained(cache, native, sqlite_probe)
        gc.collect()
        await asyncio.sleep(0)
        assert not errors

    asyncio.run(scenario())


def test_permanent_invalidation_failure_has_bounded_shared_close(monkeypatch, sqlite_probe):
    async def scenario():
        errors = []
        asyncio.get_running_loop().set_exception_handler(lambda loop, ctx: errors.append(ctx))
        before = asyncio.all_tasks()
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        calls = 0

        def broken(owner):
            nonlocal calls
            calls += 1
            raise ValueError("permanent invalidation failure")

        monkeypatch.setattr(native, "invalidate_owner", broken)
        async with cache.acquire(KEY, tree):
            cache.request_invalidation("alice")
            await until(lambda: cache.snapshot_metrics().invalidation_retries >= 2)
            first = asyncio.create_task(cache.aclose())
            second = asyncio.create_task(cache.aclose())
            await asyncio.sleep(0)
            assert not first.done() and not second.done()
            with pytest.raises(RuntimeError, match="closing"):
                await read(cache)
            with pytest.raises(RuntimeError, match="closing"):
                cache.request_invalidation("bob")
        results = await asyncio.wait_for(asyncio.gather(first, second, return_exceptions=True), 3)
        assert all(isinstance(r, ValueError) and "permanent" in str(r) for r in results)
        with pytest.raises(ValueError, match="permanent"):
            await cache.aclose()
        assert calls == cache.snapshot_metrics().invalidation_retries + 3
        assert_drained(cache, native, sqlite_probe)
        assert not any(
            t.is_alive() for pool in (cache._maintenance, cache._builders) for t in pool._threads
        )
        assert asyncio.all_tasks() == before
        del first, second, results
        gc.collect()
        await asyncio.sleep(0)
        assert not errors

    asyncio.run(scenario())


def test_closed_loop_rejects_repeated_invalidations():
    async def create():
        return InteractiveTreeCacheCoordinator()

    cache = asyncio.run(create())
    for _ in range(2):
        with pytest.raises(RuntimeError, match="event loop"):
            cache.request_invalidation("alice")
        assert cache.snapshot_metrics().pending_invalidations == 0


def test_permanent_close_error_preserves_handle_for_explicit_recovery(monkeypatch, sqlite_probe):
    async def scenario():
        native = KBTreeCache()
        cache = InteractiveTreeCacheCoordinator(native)
        entry = await read(cache)
        calls = 0

        def broken():
            nonlocal calls
            calls += 1
            raise OSError("index unavailable")

        with monkeypatch.context() as patch:
            patch.setattr(entry.index, "close", broken)
            with pytest.raises(OSError, match="index unavailable"):
                await asyncio.wait_for(cache.aclose(), 3)
        assert calls == 3
        assert entry.users == 0 and entry in native._pending_cleanup
        assert native.stats()["current_bytes"] == entry.size_bytes
        assert not any(
            t.is_alive() for pool in (cache._maintenance, cache._builders) for t in pool._threads
        )
        await asyncio.to_thread(native.close)
        assert_drained(cache, native, sqlite_probe)

    asyncio.run(scenario())


def test_scheduling_failure_keeps_fence_but_no_phantom_pending(monkeypatch, sqlite_probe):
    async def scenario():
        cache = InteractiveTreeCacheCoordinator()
        await read(cache)

        def reject(*args):
            raise RuntimeError("scheduling failed")

        with monkeypatch.context() as patch:
            patch.setattr(asyncio.get_running_loop(), "call_soon_threadsafe", reject)
            for _ in range(2):
                with pytest.raises(RuntimeError, match="scheduling failed"):
                    cache.request_invalidation("alice")
                assert cache.snapshot_metrics().pending_invalidations == 0
                with pytest.raises(StaleTreeError):
                    await read(cache, builder=unexpected)
        assert cache.request_invalidation("alice") == 3
        await until(lambda: not cache.snapshot_metrics().pending_invalidations)
        await cache.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel_all", [True, False])
def test_open_cache_cancellation_during_disk_build_or_capacity_failure(cancel_all, sqlite_probe):
    async def scenario():
        native = KBTreeCache(max_bytes=400_000)
        cache = InteractiveTreeCacheCoordinator(native)
        resume = threading.Event()
        builds = 0

        def build():
            nonlocal builds
            builds += 1
            assert resume.wait(10)
            return tree()

        async def reader():
            async with cache.acquire(KEY, build, builder_bytes=None if cancel_all else 1):
                pytest.fail("cancelled or over capacity")

        tasks = [asyncio.create_task(reader()) for _ in range(8)]
        await until(lambda: builds == 1 and cache.snapshot_metrics().coalesced == 7)
        cancelled = tasks if cancel_all else tasks[:1]
        for task in cancelled:
            task.cancel()
        results = await asyncio.gather(*cancelled, return_exceptions=True)
        assert all(isinstance(r, asyncio.CancelledError) for r in results)
        resume.set()
        if not cancel_all:
            others = await asyncio.gather(*tasks[1:], return_exceptions=True)
            assert len(others) == 7 and all(isinstance(r, TreeCacheCapacityError) for r in others)
        await until(
            lambda: not cache.snapshot_metrics().in_flight and not native.stats()["live_bytes"]
        )
        assert builds == 1
        assert native.stats()["disk_fallbacks"] == int(cancel_all)
        assert_drained(cache, native, sqlite_probe)
        if not cancel_all:
            await read(cache)
            assert_drained(cache, native, sqlite_probe)
        await cache.aclose()

    asyncio.run(scenario())
