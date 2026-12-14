"""One on-demand H.264 encoder per camera, with receive-only LAN viewers."""
import asyncio
from fractions import Fraction
import logging
from time import monotonic

from aiortc import RTCConfiguration, RTCPeerConnection, RTCRtpSender, RTCSessionDescription, VideoStreamTrack
from aiortc.mediastreams import MediaStreamError
from aiortc.sdp import SessionDescription
import av
from fastapi import HTTPException

from .vision_camera import FRESH_FRAME_SECONDS, preview_image

FPS = 20
TIME_BASE = Fraction(1, 90000)
logger = logging.getLogger(__name__)


class H264Preview:
    """A single in-flight frame. Only the ASGI loop schedules new work."""

    def __init__(self, camera):
        self.camera = camera
        self.codec = None
        self.sequence = 0
        self.number = 0
        self.next_at = 0
        self.pending = None
        self.keyframe = True

    def encode(self, jpeg, force_keyframe):
        image = preview_image(jpeg)
        if image is None:
            return None
        height, width = image.shape[:2]
        width, height = width & ~1, height & ~1
        if not self.codec or (self.codec.width, self.codec.height) != (width, height):
            codec = av.CodecContext.create("libx264", "w")
            codec.width, codec.height = width, height
            codec.pix_fmt = "yuv420p"
            codec.framerate = Fraction(FPS)
            codec.time_base = Fraction(1, FPS)
            codec.bit_rate = 2_000_000
            codec.thread_count = 2
            codec.gop_size = FPS
            codec.options = {"preset": "veryfast", "tune": "zerolatency", "profile": "baseline", "level": "3.1"}
            self.codec = codec
        frame = av.VideoFrame.from_ndarray(image[:height, :width], format="bgr24")
        frame.pts = self.number
        if force_keyframe:
            frame.pict_type = av.video.frame.PictureType.I
        return b"".join(bytes(packet) for packet in self.codec.encode(frame))

    async def packet(self, previous):
        camera = self.camera
        while not camera.stop.is_set():
            now = monotonic()
            if self.pending is not None and previous == self.number and not self.pending.done():
                # A new viewer can join in the middle of a slow encode.
                await asyncio.shield(self.pending)
                continue
            if self.pending is not None and previous < self.number:
                number, pending, timestamp = self.number, self.pending, self.timestamp
                data = await asyncio.shield(pending)
                if data:
                    packet = av.Packet(data)
                    packet.pts, packet.time_base = timestamp, TIME_BASE
                    return number, packet
                previous = number
            if now < self.next_at:
                await asyncio.sleep(self.next_at - now)
                continue
            with camera.guard:
                if (camera.sequence != self.sequence and camera.frame_times
                        and now - camera.frame_times[-1] < FRESH_FRAME_SECONDS):
                    self.sequence = camera.sequence
                    jpeg = camera.latest
                else:
                    jpeg = None
            if jpeg is None:
                await asyncio.sleep(0.01)
                continue
            self.next_at = now + 1 / FPS
            self.number += 1
            self.timestamp = round(now * 90000)
            self.pending = asyncio.get_running_loop().run_in_executor(None, self.encode, jpeg, self.keyframe)
            self.keyframe = False
        raise MediaStreamError


class CameraTrack(VideoStreamTrack):
    def __init__(self, source):
        super().__init__()
        self.source = source
        self.previous = source.number
        source.keyframe = True

    async def recv(self):
        if self.readyState != "live":
            raise MediaStreamError
        if self.previous + 1 < self.source.number:
            # A slow sender missed a reference frame. Rejoin at a keyframe.
            self.previous = self.source.number
            self.source.keyframe = True
        self.previous, packet = await self.source.packet(self.previous)
        return packet


# Session tokens are camera leases. All operations here run on the ASGI loop.
_peers = {}


async def close_peer(token, expected=None):
    peer = _peers.get(token)
    if peer is not None and (expected is None or peer is expected):
        del _peers[token]
        await peer.close()


async def close_all():
    await asyncio.gather(*(close_peer(token) for token in list(_peers)))


async def watch_peer(camera, token, peer):
    deadline = monotonic() + 8
    try:
        while _peers.get(token) is peer and not camera.stop.is_set():
            with camera.guard:
                if token not in camera.clients:
                    break
            if peer.connectionState in ("failed", "closed"):
                break
            if peer.connectionState == "connected":
                deadline = monotonic() + 5
            if monotonic() > deadline:
                break
            await asyncio.sleep(0.5)
    finally:
        await close_peer(token, peer)


async def answer(camera, token, sdp):
    # No public STUN/TURN. The browser initiates ICE to our host candidates.
    # Do not connect to addresses supplied in an HTTP request.
    try:
        offer = SessionDescription.parse(sdp)
        media, = offer.media
        if media.kind != "video" or media.direction != "recvonly":
            raise ValueError
        media.ice_candidates.clear()
        media.ice_candidates_complete = False
    except Exception as exc:
        raise HTTPException(400, "仅支持单路只读视频预览") from exc
    await close_peer(token)
    if token in _peers or not camera.touch(token):
        raise HTTPException(409, "预览会话已变更")
    peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    _peers[token] = peer
    try:
        async with asyncio.timeout(5):
            if camera.rtc_source is None:
                camera.rtc_source = H264Preview(camera)
            transceiver = peer.addTransceiver(CameraTrack(camera.rtc_source), direction="sendonly")
            transceiver.setCodecPreferences([codec for codec in RTCRtpSender.getCapabilities("video").codecs
                                             if codec.mimeType == "video/H264"])
            await peer.setRemoteDescription(RTCSessionDescription(sdp=str(offer), type="offer"))
            await peer.setLocalDescription(await peer.createAnswer())
        if "H264/90000" not in peer.localDescription.sdp:
            raise ValueError("H.264 unavailable")
        peer.camera_watch = asyncio.create_task(watch_peer(camera, token, peer))
        return {"type": "answer", "sdp": peer.localDescription.sdp}
    except asyncio.CancelledError:
        await close_peer(token, peer)
        raise
    except Exception as exc:
        await close_peer(token, peer)
        logger.info("WebRTC 预览协商失败，使用 JPEG 预览", exc_info=True)
        raise HTTPException(503, "当前连接无法启用 H.264 预览") from exc
