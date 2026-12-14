"""Opt-in stream executor. Cancellation of run() means disconnect or revocation.

The website uses the packaged journal provider. Standalone JSON requests use
the trusted workbench_sage_provider installed in the isolated interpreter.
Never take a module name from a chat request.
Failure is closed, with no replay of potentially side-effecting requests.
"""

from __future__ import annotations

import asyncio
import base64
import json
import math
import os
import sys
from collections import deque
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

from .interactive_gateway import Send

_WORKER = Path(__file__).with_name("sage_interactive_worker.py")


class ExecutionError(RuntimeError):
    pass


@dataclass(frozen=True)
class ExecutorConfig:
    executor: str = "python"
    python: str = sys.executable
    max_in_flight: int = 8
    max_bytes: int = 262144
    io_timeout: float = 30
    close_timeout: float = 0.5

    def __post_init__(self):
        if self.executor not in ("python", "sage"):
            raise ValueError("WB_CHAT_EXECUTOR must be python or sage")
        if not self.python.strip() or "\0" in self.python:
            raise ValueError("invalid WB_SAGE_EXECUTION_PYTHON")
        if type(self.max_in_flight) is not int or not 1 <= self.max_in_flight <= 8:
            raise ValueError("WB_CHAT_MAX_IN_FLIGHT must be 1..8")
        if type(self.max_bytes) is not int or not 1 <= self.max_bytes <= 16 * 1024 * 1024:
            raise ValueError("WB_CHAT_MAX_BYTES must be 1..16777216")
        for name, value in (("IO", self.io_timeout), ("CLOSE", self.close_timeout)):
            if type(value) not in (float, int) or not 0 < value < math.inf:
                raise ValueError(f"invalid WB_CHAT_{name}_TIMEOUT")

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None):
        env = os.environ if env is None else env

        def number(key, default, convert):
            try:
                return convert(env.get(key, str(default)))
            except ValueError as exc:
                raise ValueError(f"invalid {key}") from exc

        return cls(
            env.get("WB_CHAT_EXECUTOR", "python"),
            env.get("WB_SAGE_EXECUTION_PYTHON", sys.executable),
            number("WB_CHAT_MAX_IN_FLIGHT", 8, int),
            number("WB_CHAT_MAX_BYTES", 262144, int),
            number("WB_CHAT_IO_TIMEOUT", 30, float),
            number("WB_CHAT_CLOSE_TIMEOUT", 0.5, float),
        )


@dataclass(frozen=True)
class ExecutionStats:
    frames: int
    peak: int
    peak_bytes: int
    build: str
    pid: int


async def _reap(process, timeout, cancel):
    """Drain discarded stdout too, so a paused pipe cannot deadlock wait()."""
    writer = process.stdin
    if cancel and not writer.is_closing():
        try:
            writer.write(b'{"op":"cancel"}\n')
        except (OSError, RuntimeError):
            pass
    writer.close()

    async def discard():
        while await process.stdout.read(65536):
            pass

    drain = asyncio.create_task(discard())
    try:
        try:
            async with asyncio.timeout(timeout):
                await process.wait()
        except TimeoutError:
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
            await process.wait()
    finally:
        await drain
        try:
            await writer.wait_closed()
        except OSError:
            pass


class InteractiveAdapter:
    def __init__(self, config: ExecutorConfig | None = None):
        self.config = config or ExecutorConfig.from_env()

    async def run(
        self,
        native: Callable[[Send], Awaitable[None]] | None,
        send: Send,
        *,
        request: object = None,
        frames=None,
    ) -> ExecutionStats | None:
        cfg = self.config
        if cfg.executor == "python":
            if native is None:
                raise ValueError("missing native producer")
            await native(send)
            return None
        packet = (
            json.dumps(
                dict(
                    op="start",
                    journal=frames is not None,
                    request=request,
                    capacity=cfg.max_in_flight,
                    max_bytes=cfg.max_bytes,
                    close_timeout=cfg.close_timeout,
                ),
                allow_nan=False,
                separators=(",", ":"),
            ).encode()
            + b"\n"
        )
        if len(packet) > 1048576:
            raise ValueError("SAGE request exceeds 1 MiB")
        # Keep ownership even if a disconnect races pipe setup. Never start
        # provider work until the caller has received the process handle.
        spawn = asyncio.create_task(
            asyncio.create_subprocess_exec(
                cfg.python,
                "-I",
                "-u",
                str(_WORKER),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                # The journal provider has no network or credential requirements.
                env={
                    k: v
                    for k, v in os.environ.items()
                    if k.upper()
                    in {"SYSTEMROOT", "PATH", "LANG", "LC_ALL", "TEMP", "TMP", "TMPDIR"}
                }
                if frames is not None
                else None,
                limit=cfg.max_bytes * 2 + 4096,
            )
        )
        try:
            process = await asyncio.shield(spawn)
        except asyncio.CancelledError:
            try:
                process = await spawn
            except OSError:
                pass
            else:
                await _reap(process, cfg.close_timeout, True)
            raise
        except OSError as exc:
            raise ExecutionError("cannot start WB_SAGE_EXECUTION_PYTHON") from exc
        complete = False
        try:
            if frames is None:
                stats = await self._exchange(process, packet, send)
            else:
                stats = await self._journal(process, packet, frames, send)
            complete = True
            return stats
        finally:
            cleanup = asyncio.create_task(_reap(process, cfg.close_timeout, not complete))
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                await cleanup
                raise

    async def _journal(self, process, packet, frames, send):
        """Reserve credit before reading. ACK only after the real ASGI write."""
        credits = asyncio.Semaphore(self.config.max_in_flight)
        expected = deque()
        ended = False
        try:
            async with asyncio.timeout(self.config.io_timeout):
                process.stdin.write(packet)
                await process.stdin.drain()
                if json.loads(await process.stdout.readline()) != {"op": "ready"}:
                    raise ExecutionError("journal provider unavailable")
        except (OSError, ValueError, TimeoutError) as exc:
            raise ExecutionError("journal worker startup failed") from exc

        async def feed():
            nonlocal ended
            try:
                while True:
                    await credits.acquire()
                    frame = await anext(frames, None)
                    if frame is None:
                        ended = True
                        process.stdin.write(b'{"op":"end"}\n')
                        return
                    if len(frame) > self.config.max_bytes:
                        raise ExecutionError("journal frame too large")
                    expected.append(frame)
                    # Send event records, not a second copy of the SSE wire
                    # representation. Keep canonical bytes for the return check.
                    record = {"op": "input"}
                    if frame != b": ping\n\n":
                        _, event, data, _, _ = frame.split(b"\n")
                        record.update(
                            event=event.removeprefix(b"event: ").decode("ascii"),
                            data=base64.b64encode(data.removeprefix(b"data: ")).decode("ascii"),
                        )
                    process.stdin.write(json.dumps(record, separators=(",", ":")).encode() + b"\n")
                    await process.stdin.drain()
            except BaseException:
                process.stdin.close()
                raise

        async def deliver(frame):
            if not expected or expected.popleft() != frame:
                raise ExecutionError("journal mismatch")
            await send(frame)
            credits.release()

        feeder = asyncio.create_task(feed())
        try:
            result = await self._exchange(process, b"", deliver)
            if expected or not ended:
                raise ExecutionError("incomplete journal")
            return result
        finally:
            feeder.cancel()
            await asyncio.gather(feeder, return_exceptions=True)

    async def _exchange(self, process, packet, send):
        cfg = self.config
        count = 0
        while True:
            try:
                async with asyncio.timeout(cfg.io_timeout):
                    process.stdin.write(packet)
                    await process.stdin.drain()
                    line = await process.stdout.readline()
                if not line:
                    raise ExecutionError("SAGE worker exited before completion")
                event = json.loads(line)
                if not isinstance(event, dict) or not line.endswith(b"\n"):
                    raise ValueError
                if event["op"] == "error":
                    reason = event.get("reason")
                    if reason not in (
                        "missing isage",
                        "missing provider",
                        "provider failed",
                        "invalid request",
                    ):
                        raise ValueError
                    raise ExecutionError(f"SAGE worker: {reason}")
                if event["op"] == "done":
                    peak, size, build = event["peak"], event["peak_bytes"], event["build"]
                    if (
                        type(event["frames"]) is not int
                        or event["frames"] != count
                        or type(peak) is not int
                        or not int(bool(count)) <= peak <= min(cfg.max_in_flight, count)
                        or type(size) is not int
                        or not 0 <= size <= cfg.max_bytes
                        or not isinstance(build, str)
                    ):
                        raise ValueError
                    process.stdin.close()
                    async with asyncio.timeout(cfg.close_timeout):
                        if await process.wait() != 0:
                            raise ExecutionError("SAGE worker exited abnormally")
                    return ExecutionStats(count, peak, size, build, process.pid)
                if event["op"] != "frame" or type(event["seq"]) is not int or event["seq"] != count:
                    raise ValueError
                frame = base64.b64decode(event["data"], validate=True)
                if len(frame) > cfg.max_bytes:
                    raise ValueError
            except TimeoutError as exc:
                raise ExecutionError("SAGE worker timed out") from exc
            except (OSError, ValueError, KeyError, TypeError, RecursionError) as exc:
                raise ExecutionError("invalid SAGE worker response or broken pipe") from exc
            await send(frame)
            count += 1
            packet = b'{"op":"ack"}\n'
