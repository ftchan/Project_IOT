"""Local WebRTC negotiation, shared encoding and lease cleanup with no camera."""
import asyncio
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription

from server import camera_rtc as rtc
from server.vision_camera import Camera
from server.vision import CAPACITOR_REFERENCE


class RtcTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.camera = Camera(None, {"uid": "preview"}, "annotation-")
        self.photo = CAPACITOR_REFERENCE.read_bytes()
        self.addAsyncCleanup(rtc.close_all)

    async def test_rejects_uploads_and_invalid_offers_before_allocating_a_peer(self):
        client = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.addAsyncCleanup(client.close)
        client.addTransceiver("video", direction="sendrecv")
        for sdp in ["invalid", (await client.createOffer()).sdp]:
            with self.assertRaises(HTTPException) as caught:
                await rtc.answer(self.camera, self.camera.token, sdp)
            self.assertEqual(caught.exception.status_code, 400)
            self.assertNotIn(self.camera.token, rtc._peers)

    async def test_two_viewers_share_compression_and_skip_stale_frames(self):
        source = rtc.H264Preview(self.camera)
        a, b = rtc.CameraTrack(source), rtc.CameraTrack(source)
        self.camera.publish(self.photo)
        with patch.object(source, "encode", wraps=source.encode) as encode:
            first, second = await asyncio.wait_for(asyncio.gather(a.recv(), b.recv()), 3)
            encode.assert_called_once()
            self.assertEqual(bytes(first), bytes(second))
            self.assertEqual(first.pts, second.pts)
            self.assertIs(self.camera.frame(), self.photo)
            self.camera.publish(self.photo)
            self.camera.publish(self.photo)
            latest = await asyncio.wait_for(a.recv(), 2)
            self.assertGreater(latest.pts, first.pts)
            self.assertEqual(source.sequence, 3)
            self.assertEqual(encode.call_count, 2)

    async def test_receive_h264_and_release_when_camera_lease_ends(self):
        peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.addAsyncCleanup(peer.close)
        transceiver = peer.addTransceiver("video", direction="recvonly")
        offer = await peer.createOffer()
        await peer.setLocalDescription(offer)
        answer = await rtc.answer(self.camera, self.camera.token, offer.sdp)
        self.assertIn("H264/90000", answer["sdp"])
        self.assertNotIn("VP8/90000", answer["sdp"])
        await peer.setRemoteDescription(RTCSessionDescription(**answer))

        async def publish():
            while not self.camera.stop.is_set():
                self.camera.publish(self.photo)
                await asyncio.sleep(0.08)

        task = asyncio.create_task(publish())
        try:
            frame = await asyncio.wait_for(transceiver.receiver.track.recv(), timeout=5)
            self.assertEqual((frame.width, frame.height), (1280, 720))
        finally:
            self.camera.unsubscribe(self.camera.token)
            await task
        await asyncio.sleep(0.6)
        self.assertNotIn(self.camera.token, rtc._peers)
