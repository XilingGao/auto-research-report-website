"""Single serving-loop delivery fence. All protected writes must use revoke_owner.

The callback must authorize *inside* the registered stream and await each transport
write directly. The fence covers send completion, not network buffers. Uncoordinated
external commits are only detected on the next data_version sample.
"""

from __future__ import annotations

import asyncio
import math
import os
import sqlite3
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

from ..retrieval.interactive_cache import InteractiveTreeCacheCoordinator

Send = Callable[[bytes], Awaitable[None]]


class RevokedError(RuntimeError):
    """Closed admission or stale authorization generation."""


class _Reader:
    """Sequential worker-thread calls on one read-only connection per active owner."""

    def __init__(self, path: Path, owner: str):
        self.path = path
        self.owner = owner
        self.db = None

    def version(self):
        if self.db is None:
            self.identity = self.path.stat()
            self.db = sqlite3.connect(
                self.path.absolute().as_uri() + "?mode=ro",
                uri=True,
                check_same_thread=False,
                timeout=0.02,
            )
            version = self.db.execute("PRAGMA data_version").fetchone()
            row = self.db.execute(
                "SELECT owner_user_id FROM agent_kb_meta WHERE singleton=1"
            ).fetchone()
            if row != (self.owner,):
                raise RevokedError("private database owner mismatch")
            return version
        if not os.path.samestat(self.path.stat(), self.identity):
            raise RevokedError("private database replaced")
        return self.db.execute("PRAGMA data_version").fetchone()

    def close(self):
        if self.db is not None:
            self.db.close()


@dataclass
class _Owner:
    generation: int = 0
    blocked: bool = False
    streams: dict[tuple[str, str], asyncio.Task] = field(default_factory=dict)
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    stop: asyncio.Event = field(default_factory=asyncio.Event)
    barrier: asyncio.Task | None = None
    invalidated: bool = False
    watchers: int = 0


class InteractiveRevocationGate:
    """Fence on any WAL change by default. A journal-sharing application can
    supply an ACL fingerprint and must authorize anew inside every run.
    Drain this gate before closing the caller-owned cache.
    """

    def __init__(
        self,
        cache: InteractiveTreeCacheCoordinator,
        database: Callable[[str], Path],
        *,
        poll_interval: float = 0.04,
        abort_timeout: float = 1.0,
        visibility: Callable[[sqlite3.Connection], bytes] | None = None,
    ):
        if not 0 < poll_interval <= 0.05 or not 0 < abort_timeout < math.inf:
            raise ValueError("invalid poll_interval or abort_timeout")
        self._cache = cache
        self._database = database
        self._interval = poll_interval
        self._visibility = visibility
        self._timeout = abort_timeout
        self._owners: dict[str, _Owner] = {}
        self._generation = 0
        self._background: set[asyncio.Task] = set()
        self._closed = False
        self._checks = self._failures = 0

    def snapshot_metrics(self):
        return dict(
            active_streams=sum(len(o.streams) for o in self._owners.values()),
            background=len(self._background),
            wal_checks=self._checks,
            failures=self._failures,
            generations={k: v.generation for k, v in self._owners.items()},
        )

    def _track(self, coro):
        task = asyncio.create_task(coro)
        self._background.add(task)

        def finished(done):
            self._background.discard(done)
            if not done.cancelled() and done.exception() is not None:
                self._failures += 1

        task.add_done_callback(finished)
        return task

    async def _watch(self, owner, state, ready, stop):
        if stop.is_set():
            return
        reader = None
        try:
            reader = _Reader(await asyncio.to_thread(self._database, owner), owner)
            initial = await asyncio.to_thread(reader.version)
            if self._visibility:
                baseline = await asyncio.to_thread(self._visibility, reader.db)
            ready.set()
            loop = asyncio.get_running_loop()
            delay = self._interval
            while not stop.is_set():
                try:
                    async with asyncio.timeout(delay):
                        await stop.wait()
                    return
                except TimeoutError:
                    pass
                start = loop.time()
                self._checks += 1
                version = await asyncio.to_thread(reader.version)
                if version != initial:
                    if (
                        not self._visibility
                        or await asyncio.to_thread(self._visibility, reader.db) != baseline
                    ):
                        break
                    initial = version
                delay = max(0, self._interval - (loop.time() - start))
        except Exception:
            self._failures += 1
        finally:
            if not stop.is_set() and not self._closed and not state.blocked:
                receipt = self._begin_revocation(
                    owner, "private database changed or unavailable", None
                )
                if self._visibility:
                    # Keep the reader cleanup independent of drain failures.
                    def reopen(done):
                        if not done.cancelled() and done.exception() is None:
                            self.reopen_current(owner, done.result())

                    receipt.add_done_callback(reopen)
            if reader is not None:
                await asyncio.to_thread(reader.close)

    def _release_idle(self, owner: str, state: _Owner) -> None:
        if not (state.blocked or state.streams or state.barrier or state.watchers):
            del self._owners[owner]

    def _validate_owner(self, owner):
        if self._closed:
            raise RuntimeError("gate closed")
        if not isinstance(owner, str) or not 1 <= len(owner) <= 128:
            raise ValueError("invalid owner")

    def _state(self, owner):
        self._validate_owner(owner)
        if owner not in self._owners:
            self._owners[owner] = _Owner()
        return self._owners[owner]

    async def run(
        self,
        owner_id: str,
        session_id: str,
        stream_id: str,
        produce: Callable[[Send], Awaitable[None]],
        send: Send,
    ) -> None:
        state = self._state(owner_id)
        generation = state.generation
        key = (session_id, stream_id)
        if state.blocked:
            raise RevokedError("owner fenced")
        if key in state.streams:
            raise ValueError("duplicate stream")
        if not state.streams:
            # A previous reader may still be closing when the owner re-enters.
            def watched(_):
                state.watchers -= 1
                self._release_idle(owner_id, state)

            state.stop, state.ready = asyncio.Event(), asyncio.Event()
            state.watchers += 1
            watcher = self._track(self._watch(owner_id, state, state.ready, state.stop))
            watcher.add_done_callback(watched)

        def check():
            if (
                self._closed
                or state.blocked
                or generation != state.generation
                or task.cancelling()
                or state.streams.get(key) is not task
            ):
                raise RevokedError("stream fenced")

        async def write(frame):
            # Admission and the first transport instruction are on the same turn.
            check()
            await send(frame)

        pending_write = None

        async def guarded(frame):
            nonlocal pending_write
            check()
            if asyncio.current_task() is not task or pending_write is not None:
                raise RevokedError("untracked or concurrent send")
            pending_write = asyncio.create_task(write(frame))
            try:
                await asyncio.shield(pending_write)
            except asyncio.CancelledError:
                # Let the adapter cancel its worker immediately, even if the
                # transport needs longer to finish. drive still owns the write.
                pending_write.cancel()
                raise
            else:
                pending_write = None

        async def drive():
            # Publish the task before checking identity even with an eager factory.
            await asyncio.sleep(0)
            await state.ready.wait()
            check()
            try:
                await produce(guarded)
            finally:
                if pending_write is not None:
                    await asyncio.gather(pending_write, return_exceptions=True)

        task = state.streams[key] = asyncio.create_task(drive())
        try:
            await task
        finally:
            del state.streams[key]
            if not state.streams:
                state.stop.set()
                self._release_idle(owner_id, state)

    def revoke_owner(
        self,
        owner_id: str,
        *,
        reason: str = "",
        commit: Callable[[], Awaitable[None]] | None = None,
    ) -> Awaitable[int]:
        """Close synchronously. Await the returned receipt. Never commit on timeout.

        Caller cancellation cannot abandon an already requested revocation.
        Concurrent mutations for this owner commit in submission order.
        """
        return asyncio.shield(self._begin_revocation(owner_id, reason, commit))

    def _begin_revocation(self, owner_id, reason, commit):
        state = self._state(owner_id)
        state.blocked = True
        state.invalidated = False
        # Receipts must never be reused, even after dropping an idle owner.
        self._generation += 1
        state.generation = self._generation
        generation = state.generation
        state.stop.set()
        streams = tuple(state.streams.values())
        for task in streams:
            if not task.cancelling():
                task.cancel()
        previous = state.barrier

        async def drain():
            if previous is not None:
                await asyncio.gather(previous, return_exceptions=True)
            pending = set()
            if streams:
                _, pending = await asyncio.wait(streams, timeout=self._timeout)
            self._cache.request_invalidation(owner_id, reason=reason)
            if pending:
                raise TimeoutError("send did not drain, owner remains fenced")
            if commit is not None:
                await commit()
            if state.generation == generation:
                state.invalidated = True
            return generation

        state.barrier = self._track(drain())
        return state.barrier

    def reopen_current(self, owner, generation):
        # A newer queued writer owns admission. Completed drives may still be
        # awaiting removal by run() on the next event-loop turn.
        state = self._owners.get(owner)
        if self._closed or not state or state.generation != generation:
            return
        if state.streams:
            asyncio.get_running_loop().call_soon(self.reopen_current, owner, generation)
        else:
            self.reopen(owner, generation)

    def reopen(self, owner_id: str, generation: int):
        self._validate_owner(owner_id)
        state = self._owners.get(owner_id)
        if (
            state is None
            or state.streams
            or generation != state.generation
            or not state.invalidated
        ):
            raise RevokedError("missing completed revocation")
        state.blocked = False
        state.barrier = None
        state.invalidated = False
        self._release_idle(owner_id, state)

    async def aclose(self):
        self._closed = True
        tasks = set(self._background)
        for state in self._owners.values():
            state.stop.set()
            for task in state.streams.values():
                if not task.cancelling():
                    task.cancel()
                tasks.add(task)
        if tasks:
            _, pending = await asyncio.wait(tasks, timeout=self._timeout)
            if pending:
                raise TimeoutError("gate did not drain")
