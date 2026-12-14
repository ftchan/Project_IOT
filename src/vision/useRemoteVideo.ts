import { useEffect, useRef, useState } from "react";
import { cameraApi } from "./api";

// The existing MJPEG stream stays visible until the browser actually plays H.264.
export function useRemoteVideo(token?: string) {
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState<string>();
  const [fps, setFps] = useState<number>();
  useEffect(() => {
    const element = video.current;
    if (!token || !element || typeof RTCPeerConnection === "undefined") return;
    const controller = new AbortController();
    let peer: RTCPeerConnection;
    let timeout: number;
    let check: number;
    let requested = false;
    function close() {
      if (controller.signal.aborted) return;
      controller.abort();
      window.clearTimeout(timeout);
      window.clearInterval(check);
      peer?.close();
      if (element) element.srcObject = null;
      setPlaying(undefined);
      setFps(undefined);
      if (requested && token) void cameraApi.closeRtc(token).catch(() => {});
    }

    async function connect(session: string, target: HTMLVideoElement) {
      peer = new RTCPeerConnection({ iceServers: [] });
      peer.addTransceiver("video", { direction: "recvonly" });
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "failed" || peer.connectionState === "closed") close();
      };
      peer.ontrack = ({ track }) => {
        if (controller.signal.aborted) return;
        track.onended = close;
        target.srcObject = new MediaStream([track]);
        void target.play().catch(close);
      };
      target.addEventListener("playing", () => {
        window.clearTimeout(timeout);
        setPlaying(session);
        function displayedFrames() {
          const quality = target.getVideoPlaybackQuality();
          return quality.totalVideoFrames - quality.droppedVideoFrames;
        }
        let lastTime = performance.now();
        let lastFrames = displayedFrames();
        let lastReceived = lastTime;
        check = window.setInterval(() => {
          const now = performance.now();
          const frames = displayedFrames();
          if (frames > lastFrames || document.hidden) lastReceived = now;
          if (now - lastReceived > 3000) return close();
          setFps(1000 * (frames - lastFrames) / Math.max(1, now - lastTime));
          lastTime = now;
          lastFrames = frames;
        }, 1000);
      }, { once: true, signal: controller.signal });

      timeout = window.setTimeout(close, 7000);
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      if (controller.signal.aborted || !offer.sdp) return;
      requested = true;
      const answer = await cameraApi.rtc(session, offer.sdp, controller.signal);
      if (!controller.signal.aborted) await peer.setRemoteDescription(answer);
    }
    void connect(token, element).catch(close);
    return close;
  }, [token]);
  return { video, active: !!token && playing === token, fps };
}
