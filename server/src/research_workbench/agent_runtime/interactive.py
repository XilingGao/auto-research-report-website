"""Application-owned interactive execution and writer admission."""

import asyncio
import hashlib

from ..agent_storage.user_kb_store import validate_strict_user_id
from ..interactive_writes import _writing
from ..retrieval.interactive_cache import InteractiveTreeCacheCoordinator
from .interactive_adapter import InteractiveAdapter
from .interactive_gateway import InteractiveRevocationGate


def visibility(db):
    # Journal appends, heartbeat writes and indexing a new answer are normal.
    # Resample denial state only on a changed WAL. Exact rows and source
    # versions are additionally checked at every delivery.
    digest = hashlib.sha256()
    for query in (
        "SELECT * FROM kb_tombstones ORDER BY rowid",
        "SELECT source_key,source_version,study_id FROM kb_sources WHERE source_type IN ('report','note','local_file') ORDER BY rowid",
        "SELECT note_id,version,deleted_at FROM highlight_notes ORDER BY rowid",
        "SELECT file_id,state,parse_version,deleted_at FROM local_files ORDER BY rowid",
        "SELECT * FROM local_file_bindings ORDER BY rowid",
        "SELECT source_key,state,readable_until FROM kb_sources WHERE state!='ready' OR readable_until IS NOT NULL ORDER BY rowid",
        "SELECT session_id,deleted_at,archived_at FROM agent_sessions WHERE deleted_at IS NOT NULL OR archived_at IS NOT NULL ORDER BY rowid",
        "SELECT memory_id FROM agent_memories WHERE deleted_at IS NOT NULL OR state='retracted' ORDER BY rowid",
    ):
        for row in db.execute(query):
            digest.update(repr(row).encode())
    return digest.digest()


class JournalWindow:
    """Bound live producer progress by acknowledged journal sequence numbers."""

    def __init__(self, capacity):
        self.capacity = capacity
        self.acknowledged = 0
        self.published = 0
        self.changed = asyncio.Event()

    async def wait(self):
        while self.published - self.acknowledged >= self.capacity:
            self.changed.clear()
            await self.changed.wait()

    def acknowledge(self, sequence):
        self.acknowledged = max(self.acknowledged, sequence)
        self.changed.set()


class InteractiveRuntime:
    def __init__(self, service, config):
        self.loop = asyncio.get_running_loop()
        kb = service.kb_store
        self.cache = InteractiveTreeCacheCoordinator(service.tree_cache)
        self.gate = InteractiveRevocationGate(
            self.cache,
            lambda owner: kb.data_dir
            / "private-agents"
            / validate_strict_user_id(owner)
            / "agent_kb.sqlite3",
            visibility=visibility,
        )
        self.adapter = InteractiveAdapter(config)
        service.interactive = kb.interactive = self

    async def mutate(self, owner, reason, operation):
        async def run():
            async def commit():
                nonlocal result, error
                token = _writing.set((self, owner))
                try:
                    result = await operation()
                except Exception as exc:
                    # A rolled-back write still retires all prior streams.
                    error = exc
                finally:
                    _writing.reset(token)

            result = error = None
            generation = await self.gate.revoke_owner(owner, reason=reason, commit=commit)
            self.gate.reopen_current(owner, generation)
            if error:
                raise error
            return result

        return await asyncio.shield(run())

    async def aclose(self):
        await self.gate.aclose()
        await self.cache.aclose()
