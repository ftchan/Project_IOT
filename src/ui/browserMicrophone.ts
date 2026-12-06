export async function startBrowserMicrophone(signal: AbortSignal, onAudio: (frame: ArrayBuffer) => void,
  onInterrupted: (message: string) => void) {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext !== "function" || typeof AudioWorkletNode !== "function") {
    throw new Error("当前浏览器无法使用麦克风，请用支持麦克风的浏览器打开本机页面。");
  }
  signal.throwIfAborted();
  const context = new AudioContext();
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: AudioWorkletNode | undefined;
  let closed = false;
  // Some browsers hold AudioContext.resume() until the first page interaction.
  function resumeOnInteraction() {
    if (context.state === "suspended") void context.resume().catch(() => {});
  }
  function removeResumeListeners() {
    window.removeEventListener("pointerup", resumeOnInteraction, true);
    window.removeEventListener("keydown", resumeOnInteraction, true);
  }
  function close() {
    if (closed) return;
    closed = true;
    removeResumeListeners();
    signal.removeEventListener("abort", close);
    stream?.getTracks().forEach(track => track.stop());
    source?.disconnect();
    processor?.disconnect();
    processor?.port.close();
    void context.close().catch(() => {});
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    if (!context.audioWorklet) throw new Error("当前浏览器不支持麦克风音频处理。");
    if (context.state === "suspended") {
      window.addEventListener("pointerup", resumeOnInteraction, true);
      window.addEventListener("keydown", resumeOnInteraction, true);
    }
    const media = navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false },
    }).then(device => {
      if (closed) {
        device.getTracks().forEach(track => track.stop());
        throw new DOMException("Microphone closed", "AbortError");
      }
      stream = device;
      return device;
    });
    const [device] = await Promise.all([
      media, context.resume(), context.audioWorklet.addModule("/speech-input-worklet.js"),
    ]);
    removeResumeListeners();
    signal.throwIfAborted();
    source = context.createMediaStreamSource(device);
    processor = new AudioWorkletNode(context, "speech-input", { channelCount: 1, channelCountMode: "explicit" });
    processor.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => onAudio(data);
    processor.onprocessorerror = () => onInterrupted("浏览器音频处理已中断，请重新开启监听。");
    for (const track of device.getAudioTracks()) {
      if (track.readyState === "ended") throw new Error("麦克风已断开，请重新连接后开启监听。");
      track.addEventListener("ended", () => onInterrupted("麦克风已断开，请重新连接后开启监听。"), { once: true });
    }
    // Keep the processor scheduled with its silent output.
    source.connect(processor);
    processor.connect(context.destination);
    return Math.round(context.sampleRate);
  } catch (error) {
    close();
    if (error instanceof DOMException) {
      if (error.name === "NotAllowedError" || error.name === "SecurityError") {
        throw new Error("浏览器未获麦克风权限，请在网站权限或系统设置中允许后重试。");
      }
      if (error.name === "NotFoundError" || error.name === "NotReadableError") {
        throw new Error("浏览器无法读取麦克风，请检查系统输入设备后重试。");
      }
    }
    throw error;
  }
}
