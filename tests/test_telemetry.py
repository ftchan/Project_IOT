import asyncio
import json
import unittest
from unittest.mock import Mock

from fastapi import WebSocketDisconnect

from server.telemetry import SnapshotStream


class SharedTelemetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_viewers_share_each_serialized_frame_and_disconnect_independently(self):
        cell = Mock()
        cell.snapshot.side_effect = lambda: {"abbLive": {"observedAtMs": cell.snapshot.call_count}}
        stream = SnapshotStream(cell, 10)

        class Viewer:
            def __init__(self, limit):
                self.limit = limit
                self.messages = []

            async def accept(self):
                pass

            async def send_text(self, message):
                self.messages.append(message)
                if len(self.messages) == self.limit:
                    raise WebSocketDisconnect()

        viewers = [Viewer(1), Viewer(2), Viewer(3), Viewer(3)]
        await asyncio.gather(*(stream.stream(viewer) for viewer in viewers))
        self.assertEqual(cell.snapshot.call_count, 3)
        for viewer in viewers:
            self.assertEqual(len(viewer.messages), viewer.limit)
            for index, message in enumerate(viewer.messages):
                self.assertIs(message, viewers[-1].messages[index])
                self.assertEqual(json.loads(message)["abbLive"]["observedAtMs"], index + 1)
