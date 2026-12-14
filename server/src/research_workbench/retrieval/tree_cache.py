"""Owner-isolated LRU of immutable trees and locked, reusable SQLite FTS indexes.

Leases pin entries through asynchronous retrieval. Eviction never closes an index
in use; pinned bytes remain charged until release, including invalidated entries.
"""

from __future__ import annotations

import shutil
import sqlite3
import sys
import tempfile
import time
import weakref
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, fields, is_dataclass
from pathlib import Path
from threading import Condition, Event, RLock, get_ident
from types import SimpleNamespace

from .decision_rag import LocalFTS5Index
from .transport_security import bounded_integer
from .tree_builder import KBTree

MAX_CACHE_BYTES = 512 * 1024 * 1024


def estimate_tree_entry_bytes(tree, *, include_fts_estimate=True):
    """Deep Python allocation size plus conservative UTF-8/SQLite page allowance.

    Count shared Python objects once, mapping storage separately from proxies,
    and SQLite's independent JSON/text/postings copies (8x text plus per-row and
    connection overhead). Insertion additionally checks actual SQLite page bytes.
    This is an allocation estimate, not a process RSS or allocator guarantee.
    """
    seen = set()

    def size(value):
        if id(value) in seen:
            return 0
        seen.add(id(value))
        result = sys.getsizeof(value)
        if isinstance(value, str):
            return result + len(value.encode("utf-8"))
        if isinstance(value, Mapping):
            return (
                result
                + sys.getsizeof(dict(value))
                + sum(size(k) + size(v) for k, v in value.items())
            )
        if isinstance(value, (tuple, list, set, frozenset)):
            return result + sum(size(v) for v in value)
        if is_dataclass(value):
            return result + sum(size(getattr(value, f.name)) for f in fields(value))
        return result

    result = size(tree) + 1024
    if include_fts_estimate:
        # All node strings, including recursively nested metadata and source IDs,
        # are serialized into SQLite independently of the immutable Python tree.
        fts_bytes = 512 * 1024 + 8 * result + 2048 * len(tree.nodes)
        result += ((fts_bytes + 4095) // 4096) * 4096
    return result


# Includes the connection, bounded pager cache and one-row serialization scratch.
# The immutable tree is charged separately, including on disk-backed leases.
DISK_INDEX_BYTES = 256 * 1024
SQLITE_PAGE_BYTES = 4096
ADMISSION_TIMEOUT = 0.05


class TreeCacheCapacityError(RuntimeError):
    """Use the owner's existing FTS index when no bounded lease can fit."""

    def __init__(self):
        super().__init__("tree_cache_capacity")


class _DiskIndex(LocalFTS5Index):
    def __init__(self):
        self.directory = Path(tempfile.mkdtemp(prefix="workbench-fts-"))
        self._closed = False
        self._removed = False

    def open(self) -> None:
        """Keep the directory reachable by the builder if SQLite setup fails."""
        super().__init__(self.directory / "index.sqlite3")
        self._connection.executescript(
            "PRAGMA cache_size=-128; PRAGMA temp_store=FILE; PRAGMA mmap_size=0;"
        )

    def index_tree(self, tree, *, replace_sources=True):
        # The base implementation materializes all JSON/search rows at once.
        # Commit one node at a time so disk fallback never duplicates a whole tree
        # or accumulates an unbounded FTS pending-terms buffer in RAM.
        for node in tree.nodes:
            super().index_tree(SimpleNamespace(nodes=(node,)), replace_sources=False)

    def close(self):
        if not self._closed:
            if hasattr(self, "_connection"):
                super().close()
            self._closed = True
        if not self._removed:
            try:
                shutil.rmtree(self.directory)
            except FileNotFoundError:
                if self.directory.exists():
                    raise
            self._removed = True


@dataclass(eq=False)
class TreeCacheEntry:
    tree: object
    index: LocalFTS5Index
    size_bytes: int
    users: int = 0
    valid: bool = True
    owner_id: str = ""


@dataclass
class _CleanupAttempt:
    """One physical close. Waiters retain this result even if a retry starts."""

    thread_id: int = field(default_factory=get_ident)
    done: Event = field(default_factory=Event)
    error: BaseException | None = None


@dataclass
class _Cleanup:
    """The original charge remains live until this handle closes successfully."""

    entry: TreeCacheEntry
    transient: bool = False
    construction: bool = False
    attempt: _CleanupAttempt | None = None


CacheIdentity = tuple[str, int, str]


class TreeLease:
    """One pinned reference. Release on a worker, since the last release may close SQLite."""

    def __init__(
        self, cache: KBTreeCache, key: CacheIdentity, entry: TreeCacheEntry, transient: bool
    ) -> None:
        self._cache = cache
        self._key = key
        self.entry = entry
        self._transient = transient
        self._released = False

    def retain(self) -> TreeLease:
        """Pin the same result for another waiter, including disk fallbacks."""
        with self._cache._lock:
            if self._released or not self.entry.valid or self._cache._closed:
                raise RuntimeError("tree lease unavailable")
            self.entry.users += 1
            return TreeLease(self._cache, self._key, self.entry, self._transient)

    def release(self) -> None:
        """Return this reference exactly once."""
        with self._cache._condition:
            if not self._released:
                self._released = True
                self._cache._unpin(self._key, self.entry, self._transient)
        self._cache._cleanup(self.entry)


def _close_entries(pending, *collections):
    for item in pending.values():
        item.entry.index.close()
    pending.clear()
    for entries in collections:
        for entry in tuple(entries.values()):
            entry.index.close()
        entries.clear()


class KBTreeCache:
    def __init__(self, *, max_bytes=MAX_CACHE_BYTES, max_entries=64):
        self.max_bytes = bounded_integer(max_bytes, 1024, MAX_CACHE_BYTES)
        self.max_entries = bounded_integer(max_entries, 1, 10000)
        self._lock = RLock()
        self._condition = Condition(self._lock)
        self._construction_lock = RLock()
        self._epoch = 0
        self._entries = OrderedDict()
        self._transients = {}
        self._pending_cleanup: dict[TreeCacheEntry, _Cleanup] = {}
        self._closed = False
        self._bytes = self._transient_bytes = self._reserved = self._peak = 0
        self._hits = self._misses = self._evictions = self._oversized = 0
        self._disk_fallbacks = self._capacity_rejections = 0
        self._finalizer = weakref.finalize(
            self, _close_entries, self._pending_cleanup, self._entries, self._transients
        )

    def _charged(self):
        return self._bytes + self._transient_bytes + self._reserved

    def _detach(self, key: CacheIdentity) -> TreeCacheEntry:
        """Under the metadata lock, take an unpinned index out of circulation."""
        entry = self._entries.pop(key)
        self._pending_cleanup[entry] = _Cleanup(entry)
        return entry

    def _cleanup(self, entry: TreeCacheEntry) -> _CleanupAttempt | None:
        """Close a detached handle or return the attempt already doing so."""
        with self._lock:
            item = self._pending_cleanup.get(entry)
            if item is None:
                return None
            if item.attempt is not None:
                return item.attempt
            item.attempt = _CleanupAttempt()
        self._finish_cleanup(item)
        return None

    def _finish_cleanup(self, item: _Cleanup, *, keep_reservation: bool = False) -> None:
        entry = item.entry
        attempt = item.attempt
        assert attempt is not None
        try:
            entry.index.close()
        except BaseException as error:
            with self._condition:
                attempt.error = error
                item.attempt = None
                attempt.done.set()
                self._condition.notify_all()
            raise
        with self._condition:
            del self._pending_cleanup[entry]
            if item.construction:
                if not keep_reservation:
                    self._reserved -= entry.size_bytes
            elif item.transient:
                self._transient_bytes -= entry.size_bytes
            else:
                self._bytes -= entry.size_bytes
            attempt.done.set()
            self._condition.notify_all()

    def _discard_index(
        self, owner: str, index: LocalFTS5Index, size: int, *, fallback: bool = False
    ) -> None:
        # Transfer the construction charge before doing I/O. On successful
        # fallback the same reservation protects the tree until it is resized.
        entry = TreeCacheEntry(None, index, size, valid=False, owner_id=owner)
        item = _Cleanup(entry, construction=True, attempt=_CleanupAttempt())
        with self._lock:
            self._pending_cleanup[entry] = item
        self._finish_cleanup(item, keep_reservation=fallback)

    def _reclaim(self, entry: TreeCacheEntry) -> bool:
        """Admission is best effort. Explicit cleanup still reports failures."""
        try:
            return self._cleanup(entry) is None
        except Exception:
            # The detached handle stays charged and available for a later retry.
            return False

    def _reserve(self, amount, *, previous=0, wait=True):
        # Re-evaluate admission and victim selection after every unlocked close.
        deadline = time.monotonic() + (ADMISSION_TIMEOUT if wait else 0)
        attempted: set[TreeCacheEntry] = set()
        while True:
            with self._condition:
                if self._closed:
                    raise RuntimeError("tree cache closed")
                if self._charged() - previous + amount <= self.max_bytes:
                    self._reserved += amount - previous
                    self._peak = max(self._peak, self._charged())
                    return True
                victim = next(
                    (
                        entry
                        for entry, item in self._pending_cleanup.items()
                        if item.attempt is None and entry not in attempted
                    ),
                    None,
                )
                if victim is None:
                    for key, entry in self._entries.items():
                        if not entry.users:
                            victim = self._detach(key)
                            self._evictions += 1
                            break
                if victim is None:
                    remaining = deadline - time.monotonic()
                    if amount > self.max_bytes or remaining <= 0:
                        return False
                    self._condition.wait(remaining)
                    continue
            if not self._reclaim(victim):
                attempted.add(victim)

    @contextmanager
    def reserve(self, amount):
        """Nonblocking scratch reservation; never acquire owner storage here."""
        if type(amount) is not int or amount < 1:
            raise ValueError("invalid tree construction bound")
        if not self._reserve(amount, wait=False):
            with self._condition:
                self._oversized += int(amount > self.max_bytes)
                self._capacity_rejections += 1
                raise TreeCacheCapacityError()
        try:
            yield amount
        finally:
            with self._condition:
                self._reserved -= amount
                self._condition.notify_all()

    @contextmanager
    def acquire(
        self,
        owner_user_id,
        kb_generation,
        tree_fingerprint,
        builder,
        *,
        builder_bytes=None,
        wait=True,
    ):
        """Lease a charged tree/index, or raise before an unbounded allocation.

        builder_bytes is a conservative bound on the factory's Python working
        set, supplied by the runtime's streaming DB preflight. Unknown factories
        reserve the available budget before being invoked and must fit it.
        """
        key = self._identity(owner_user_id, kb_generation, tree_fingerprint)
        entry, transient = self._checkout(key, builder, builder_bytes, wait=wait)
        try:
            yield entry
        except BaseException:
            with self._lock:
                entry.valid = False
            raise
        finally:
            with self._condition:
                self._unpin(key, entry, transient)
            self._cleanup(entry)

    def _unpin(self, key: CacheIdentity, entry: TreeCacheEntry, transient: bool) -> None:
        entry.users -= 1
        if transient and not entry.users:
            del self._transients[id(entry)]
            self._pending_cleanup[entry] = _Cleanup(entry, transient=True)
        elif not entry.users and (self._closed or not entry.valid):
            self._detach(key)
        self._condition.notify_all()

    @staticmethod
    def _identity(owner_user_id: str, kb_generation: int, tree_fingerprint: str) -> CacheIdentity:
        if (
            not isinstance(owner_user_id, str)
            or not 1 <= len(owner_user_id) <= 128
            or type(kb_generation) is not int
            or not 1 <= kb_generation < 2**63
            or not isinstance(tree_fingerprint, str)
            or not 1 <= len(tree_fingerprint) <= 128
        ):
            raise ValueError("invalid cache identity")
        return (owner_user_id, kb_generation, tree_fingerprint)

    @contextmanager
    def metadata(self) -> Iterator[None]:
        """Serialize external epoch transitions with publication. Never wait or do I/O here."""
        with self._lock:
            yield

    def has_owner_entries(self, owner_id: str, *, valid_only: bool = False) -> bool:
        """Check reusable keys, optionally including invalid pins and temporary indexes."""
        with self._lock:
            if valid_only:
                return any(
                    key[0] == owner_id and entry.valid for key, entry in self._entries.items()
                )
            return (
                any(key[0] == owner_id for key in self._entries)
                or any(entry.owner_id == owner_id for entry in self._transients.values())
                or any(entry.owner_id == owner_id for entry in self._pending_cleanup)
            )

    def acquire_hot_lease(
        self, owner_user_id: str, kb_generation: int, tree_fingerprint: str
    ) -> TreeLease | None:
        """Pin a valid hit without construction, waiting for admission, or SQLite I/O."""
        key = self._identity(owner_user_id, kb_generation, tree_fingerprint)
        with self._lock:
            entry = self._cached(key)
            return TreeLease(self, key, entry, False) if entry is not None else None

    def acquire_guarded_lease(
        self,
        key: CacheIdentity,
        builder: Callable[[], KBTree],
        *,
        builder_bytes: int | None,
        check_epoch: Callable[[], None],
    ) -> TreeLease:
        """Worker checkout with a metadata-only guard that raises on revocation."""
        key = self._identity(*key)
        entry, transient = self._checkout_guarded(
            key, builder, builder_bytes, check_epoch=check_epoch
        )
        return TreeLease(self, key, entry, transient)

    def _cached(self, key):
        if self._closed:
            raise RuntimeError("tree cache closed")
        entry = self._entries.get(key)
        if entry is not None and entry.valid:
            self._hits += 1
            self._entries.move_to_end(key)
            entry.users += 1
            return entry
        return None

    def _checkout(self, key, builder, builder_bytes, *, wait=True):
        return self._checkout_guarded(key, builder, builder_bytes, wait=wait, check_epoch=None)

    def _checkout_guarded(
        self,
        key: CacheIdentity,
        builder: Callable[[], KBTree],
        builder_bytes: int | None,
        *,
        wait: bool = True,
        check_epoch: Callable[[], None] | None,
    ) -> tuple[TreeCacheEntry, bool]:
        with self._lock:
            if check_epoch is not None:
                check_epoch()
            entry = self._cached(key)
            if entry is not None:
                return entry, False
        # Owner DB reads never hold the cache mutex: deletion can invalidate
        # while a factory waits on owner storage without reversing lock order.
        # A caller holding an owner read snapshot must not wait for a builder
        # that could itself be waiting for that owner's connection. No builder
        # or DB connection acquisition runs under _condition.
        if not self._construction_lock.acquire(blocking=wait):
            with self._lock:
                self._capacity_rejections += 1
            raise TreeCacheCapacityError()
        try:
            reserved = 0
            index = None
            tree = None
            try:
                with self._condition:
                    if check_epoch is not None:
                        check_epoch()
                    entry = self._cached(key)
                    if entry is not None:
                        return entry, False
                    self._misses += 1
                    epoch = self._epoch
                    initial = (
                        max(DISK_INDEX_BYTES, self.max_bytes - self._charged())
                        if builder_bytes is None
                        else builder_bytes
                    )
                    if type(initial) is not int or initial < 1:
                        raise ValueError("invalid tree construction bound")
                if not self._reserve(initial, wait=wait):
                    with self._lock:
                        self._oversized += int(initial > self.max_bytes)
                    raise TreeCacheCapacityError()
                reserved = initial
                if check_epoch is not None:
                    with self._lock:
                        check_epoch()
                tree = builder()
                tree_bytes = estimate_tree_entry_bytes(tree, include_fts_estimate=False)
                estimated = estimate_tree_entry_bytes(tree)
                # The caller's bound includes builder scratch, not only its result.
                if tree_bytes > reserved:
                    raise TreeCacheCapacityError()
                with self._condition:
                    disk = (
                        estimated > self.max_bytes
                        or estimated < 4 * tree_bytes + 256 * 1024
                        or epoch != self._epoch
                        or key in self._entries
                    )
                    self._oversized += int(estimated > self.max_bytes)
                if not disk:
                    disk = not self._reserve(estimated, previous=reserved, wait=wait)
                    if not disk:
                        reserved = estimated
                if not disk:
                    index = LocalFTS5Index()
                    # Enforce page growth *before* insertion, rather than merely
                    # detecting a budget breach after the allocation happened.
                    pages = (reserved - 4 * tree_bytes - 128 * 1024) // SQLITE_PAGE_BYTES
                    index._connection.execute(f"PRAGMA max_page_count={pages}")
                    try:
                        index.index_tree(tree)
                    except sqlite3.DatabaseError as error:
                        if error.sqlite_errorcode != sqlite3.SQLITE_FULL:
                            raise
                        disk = True
                    else:
                        actual = index._connection.execute("PRAGMA page_count").fetchone()[0]
                        page_size = index._connection.execute("PRAGMA page_size").fetchone()[0]
                        size = max(estimated, tree_bytes + actual * page_size + 128 * 1024)
                        disk = not self._reserve(size, previous=reserved, wait=wait)
                        if not disk:
                            reserved = size
                if disk:
                    if index is not None:
                        old_index, old_size = index, reserved
                        index, reserved = None, 0
                        self._discard_index(key[0], old_index, old_size, fallback=True)
                        reserved = old_size
                    # Account retained nodes and per-node serialization on disk too.
                    size = 4 * tree_bytes + DISK_INDEX_BYTES
                    if not self._reserve(size, previous=reserved, wait=wait):
                        raise TreeCacheCapacityError()
                    reserved = size
                    index = _DiskIndex()
                    index.open()
                    # Bound the temporary file too. Unexpected disk growth takes
                    # the same explicit owner-FTS fallback as exhausted RAM.
                    pages = max(32, (estimated + SQLITE_PAGE_BYTES - 1) // SQLITE_PAGE_BYTES)
                    index._connection.execute(f"PRAGMA max_page_count={pages}")
                    try:
                        index.index_tree(tree)
                    except sqlite3.DatabaseError as error:
                        if error.sqlite_errorcode == sqlite3.SQLITE_FULL:
                            raise TreeCacheCapacityError() from None
                        raise
                with self._condition:
                    if self._closed:
                        raise RuntimeError("tree cache closed")
                    if check_epoch is not None:
                        check_epoch()
                    victim = None
                    if (
                        not disk
                        and epoch == self._epoch
                        and key not in self._entries
                        and len(self._entries) >= self.max_entries
                    ):
                        for old_key, old in tuple(self._entries.items()):
                            if not old.users:
                                victim = self._detach(old_key)
                                self._evictions += 1
                                break
                if victim is not None:
                    self._reclaim(victim)
                with self._condition:
                    # Eviction may have interleaved with invalidation or shutdown.
                    if self._closed:
                        raise RuntimeError("tree cache closed")
                    if check_epoch is not None:
                        check_epoch()
                    transient = (
                        disk
                        or epoch != self._epoch
                        or key in self._entries
                        or len(self._entries) >= self.max_entries
                    )
                    entry = TreeCacheEntry(tree, index, reserved, users=1, owner_id=key[0])
                    if transient:
                        self._transients[id(entry)] = entry
                        self._transient_bytes += reserved
                    else:
                        self._entries[key] = entry
                        self._bytes += reserved
                    self._disk_fallbacks += int(disk)
                    self._reserved -= reserved
                    reserved = 0
                    index = None
                    return entry, transient
            except TreeCacheCapacityError:
                with self._lock:
                    self._capacity_rejections += 1
                raise
            finally:
                tree = None
                if index is not None:
                    self._discard_index(key[0], index, reserved)
                elif reserved:
                    with self._condition:
                        self._reserved -= reserved
                        self._condition.notify_all()
        finally:
            self._construction_lock.release()

    def _invalidate(
        self, owner: str | None, *, all_owners: bool = False, closing: bool = False
    ) -> None:
        with self._condition:
            if closing:
                self._closed = True
            self._epoch += 1
            for key, entry in tuple(self._entries.items()):
                if all_owners or key[0] == owner:
                    entry.valid = False
                    if not entry.users:
                        self._detach(key)
            # Capture running attempts at the same instant as detachment. A
            # concurrent retry must not replace the result owed to this close.
            pending = self._cleanup_snapshot(owner, all_owners)
            self._condition.notify_all()
        self._clean_batch(pending, wait=closing)

    def _cleanup_snapshot(
        self, owner: str | None, all_owners: bool
    ) -> list[tuple[TreeCacheEntry, _CleanupAttempt | None]]:
        return [
            (entry, item.attempt)
            for entry, item in self._pending_cleanup.items()
            if all_owners or entry.owner_id == owner
        ]

    def retry_cleanup(self, owner: str | None, *, all_owners: bool = False) -> None:
        """Retry detached handles on a worker without invalidating fresh entries."""
        with self._lock:
            pending = self._cleanup_snapshot(owner, all_owners)
        self._clean_batch(pending, wait=False)

    def _clean_batch(
        self, pending: list[tuple[TreeCacheEntry, _CleanupAttempt | None]], *, wait: bool
    ) -> None:
        failures: list[BaseException] = []
        seen: set[TreeCacheEntry] = set()
        reentrant = False
        while pending:
            running = []
            for entry, attempt in pending:
                try:
                    if attempt is None:
                        attempt = self._cleanup(entry)
                    if wait and attempt is not None:
                        if attempt.thread_id == get_ident():
                            reentrant = True
                        else:
                            running.append(attempt)
                except Exception as error:
                    # One broken handle must not prevent unrelated closes.
                    failures.append(error)
            if not wait:
                break
            for attempt in running:
                if reentrant and not attempt.done.is_set():
                    # Two different close callbacks may both reenter close().
                    # Neither may block the other callback from returning.
                    failures.append(RuntimeError("reentrant close during concurrent cleanup"))
                    continue
                attempt.done.wait()
                if attempt.error is not None:
                    failures.append(attempt.error)
            # A last reader may have detached another handle while we waited.
            # Never retry a failed attempt within this same close operation.
            seen.update(entry for entry, _ in pending)
            with self._lock:
                pending = [
                    (entry, item.attempt)
                    for entry, item in self._pending_cleanup.items()
                    if entry not in seen
                ]
        if len(failures) == 1:
            raise failures[0]
        if failures:
            raise BaseExceptionGroup("tree index cleanup failed", failures)

    def invalidate_owner(self, owner_user_id):
        self._invalidate(owner_user_id)

    def clear(self):
        self._invalidate(None, all_owners=True)

    def close(self):
        self._invalidate(None, all_owners=True, closing=True)

    def record_owner_disk_fallback(self):
        with self._lock:
            self._disk_fallbacks += 1

    def stats(self):
        with self._lock:
            return dict(
                current_bytes=self._bytes,
                transient_bytes=self._transient_bytes,
                reserved_bytes=self._reserved,
                live_bytes=self._bytes + self._transient_bytes,
                peak_bytes=self._peak,
                max_bytes=self.max_bytes,
                entry_count=len(self._entries),
                max_entries=self.max_entries,
                hits=self._hits,
                misses=self._misses,
                evictions=self._evictions,
                oversized_bypasses=self._oversized,
                disk_fallbacks=self._disk_fallbacks,
                capacity_rejections=self._capacity_rejections,
            )

    health = stats
