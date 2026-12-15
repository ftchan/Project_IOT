"""Share one serialized workcell snapshot per display interval on the ASGI loop."""

import asyncio
import json

from fastapi import WebSocket, WebSocketDisconnect


class SnapshotStream:
    def __init__(self, workcell, sample_hz):
        self.workcell = workcell
        self.interval = 1 / sample_hz
        self.next_tick = 0
        self.message = None

    async def stream(self, websocket: WebSocket):
        await websocket.accept()
        loop = asyncio.get_running_loop()
        try:
            while True:
                # No await during generation. Slow clients skip frames independently.
                now = loop.time()
                if now >= self.next_tick:
                    self.message = json.dumps(self.workcell.snapshot(), separators=(",", ":"), ensure_ascii=False)
                    self.next_tick = now + self.interval
                deadline = self.next_tick
                await websocket.send_text(self.message)
                # Always yield even if serialization exceeded an entire interval.
                await asyncio.sleep(max(0, deadline - loop.time()))
                while (remaining := deadline - loop.time()) > 0:
                    await asyncio.sleep(remaining)
        except (WebSocketDisconnect, RuntimeError):
            return
