"""Worker-thread entry points for owner-scoped revocations."""

import asyncio
from concurrent.futures import Future
from contextvars import ContextVar
from functools import wraps

_writing = ContextVar("interactive_writer", default=None)


def fenced(owner_of):
    """For synchronous worker entry points. Keep transaction and handles on
    their owning thread. Never wait for a worker from a saturated thread pool.
    """

    def decorate(function):
        @wraps(function)
        def execute(store, *args, **kwargs):
            runtime = getattr(getattr(store, "kb", store), "interactive", None)
            if runtime is None:
                return function(store, *args, **kwargs)
            owner = owner_of(store, *args, **kwargs)
            if _writing.get() == (runtime, owner):
                return function(store, *args, **kwargs)
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop is runtime.loop:
                raise RuntimeError("interactive mutation requires worker thread")
            admitted, finished = Future(), Future()

            async def commit():
                admitted.set_result(None)
                await asyncio.wrap_future(finished)

            receipt = asyncio.run_coroutine_threadsafe(
                runtime.mutate(owner, function.__name__, commit), runtime.loop
            )

            def failed(done):
                if not admitted.done():
                    admitted.set_exception(done.exception() or RuntimeError("writer unavailable"))

            receipt.add_done_callback(failed)
            admitted.result()
            token = _writing.set((runtime, owner))
            try:
                return function(store, *args, **kwargs)
            finally:
                _writing.reset(token)
                finished.set_result(None)
                receipt.result()

        return execute

    return decorate
