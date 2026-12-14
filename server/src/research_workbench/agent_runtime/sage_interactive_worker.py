"""Private one-request NDJSON child. Run by path with the isolated interpreter."""

import asyncio
import base64
import json
import sys
from collections import deque
from contextlib import aclosing
from importlib.metadata import distribution


def emit(**event):
    sys.__stdout__.buffer.write(json.dumps(event, separators=(",", ":")).encode() + b"\n")
    sys.__stdout__.buffer.flush()


async def execute(spec, plan_type, provider, build):
    capacity, budget = spec["capacity"], spec["max_bytes"]
    # Credits include frames still in the plan, the pipe and the downstream send.
    outstanding = deque()
    credit = asyncio.Event()
    credit.set()
    used = peak = peak_bytes = sent = acknowledged = 0
    cancelled = False

    journal = asyncio.Queue(capacity) if spec.get("journal") else None

    async def prepare(request):
        return journal if journal is not None else request

    async def source(request, context):
        nonlocal used, peak, peak_bytes
        async with aclosing(provider(context)) as frames:
            while True:
                while len(outstanding) >= capacity or used >= budget:
                    credit.clear()
                    await credit.wait()
                try:
                    frame = await anext(frames)
                except StopAsyncIteration:
                    break
                if not isinstance(frame, bytes) or len(frame) > budget:
                    raise ValueError("invalid frame")
                while used + len(frame) > budget:
                    credit.clear()
                    await credit.wait()
                used += len(frame)
                outstanding.append(len(frame))
                peak = max(peak, len(outstanding))
                peak_bytes = max(peak_bytes, used)
                yield frame

    async def commands(run):
        nonlocal cancelled, used, acknowledged
        try:
            while True:
                line = await asyncio.to_thread(sys.stdin.buffer.readline, budget * 2 + 128)
                if journal is not None and line:
                    item = json.loads(line)
                    if item.get("op") in ("input", "end"):
                        await journal.put(item)
                        continue
                if line != b'{"op":"ack"}\n' or acknowledged >= sent:
                    break
                used -= outstanding.popleft()
                acknowledged += 1
                credit.set()
        finally:
            cancelled = True
            run.abort_threadsafe()
            credit.set()

    plan = plan_type(
        prepare,
        source,
        capacity=capacity,
        max_bytes=budget,
        size_of=len,
        max_concurrency=1,
        close_timeout=spec["close_timeout"],
    )
    async with plan.start(spec["request"], lambda _: not cancelled) as run:
        reader = asyncio.create_task(commands(run))
        try:
            slot = []
            while await run.deliver(slot.append):
                data = base64.b64encode(slot.pop()).decode("ascii")
                sent += 1
                await asyncio.to_thread(emit, op="frame", seq=sent - 1, data=data)
            while outstanding and not cancelled:
                credit.clear()
                await credit.wait()
            if not cancelled:
                emit(op="done", frames=sent, peak=peak, peak_bytes=peak_bytes, build=build)
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)


async def serve(spec, plan_type, stream, build):
    # Emit failures before asyncio.run joins the blocking stdin reader. The
    # parent closes stdin on every terminal response.
    try:
        await execute(spec, plan_type, stream, build)
    except Exception:
        emit(op="error", reason="provider failed")


def main():
    # Reserve stdout for protocol messages, including during provider imports.
    sys.stdout = sys.stderr
    try:
        line = sys.stdin.buffer.readline(1048577)
        spec = json.loads(line)
        if (
            not line.endswith(b"\n")
            or len(line) > 1048576
            or spec["op"] != "start"
            or not 1 <= spec["capacity"] <= 8
            or not 1 <= spec["max_bytes"] <= 16777216
        ):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        emit(op="error", reason="invalid request")
        return
    try:
        from sage.runtime.interactive import InteractivePlan

        metadata = distribution("isage")
        build_number = next(
            (
                line[7:]
                for line in metadata.read_text("WHEEL").splitlines()
                if line.startswith("Build: ")
            ),
            "",
        )
        build = metadata.version + ("+" + build_number if build_number else "")
    except ImportError:
        emit(op="error", reason="missing isage")
        return
    try:
        if spec.get("journal"):
            # -I excludes the script directory. Load only our packaged sibling.
            from pathlib import Path
            from runpy import run_path

            stream = run_path(str(Path(__file__).with_name("journal_provider.py")))["stream"]
        else:
            from workbench_sage_provider import stream
    except ImportError:
        emit(op="error", reason="missing provider")
        return
    if spec.get("journal"):
        emit(op="ready")
    asyncio.run(serve(spec, InteractivePlan, stream, build))


if __name__ == "__main__":
    main()
