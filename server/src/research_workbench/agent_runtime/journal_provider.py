"""Isolated InteractivePlan source. No store access or model credentials."""

import base64
import json


async def stream(inputs):
    turn = previous = None
    while True:
        record = await inputs.get()
        if record["op"] == "end":
            return
        if "event" not in record:
            yield b": ping\n\n"
            continue
        data = base64.b64decode(record["data"], validate=True)
        envelope = json.loads(data)
        identity, sequence = envelope["turnId"], envelope["seq"]
        if turn is not None and (turn != identity or sequence <= previous):
            raise ValueError("out of order journal")
        turn, previous = identity, sequence
        event = record["event"]
        header = f"id: {turn}:{sequence}\nevent: {event}\ndata: ".encode("ascii")
        yield header + data + b"\n\n"
