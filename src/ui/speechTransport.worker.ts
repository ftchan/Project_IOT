// Transfer the worklet's port here so rendering never queues microphone frames on the UI thread.
type Connect = { url: string; port: MessagePort };
type Control = "suspend" | "monitor_wake" | "resume" | "resume_listening";

self.onmessage = ({ data: { url, port } }: MessageEvent<Connect>) => {
  const socket = new WebSocket(url);
  let streaming = false;
  const fail = (message: string) => {
    streaming = false;
    self.postMessage({ type: "error", code: "transport", message, recoverable: false });
  };
  socket.onopen = () => self.postMessage({ type: "connected" });
  socket.onclose = () => fail("本地语音连接已断开，请重新开启监听。");
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(data);
    if (event.type === "state") {
      streaming = event.state !== "stopped" && (event.state !== "suspended" || event.reason === "barge_in");
    }
    self.postMessage(event);
  };
  self.onmessage = ({ data }: MessageEvent<Control>) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(data);
    // WebSocket ordering puts the resume instruction ahead of the first audio frame.
    if (data === "resume_listening") streaming = true;
  };
  port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
    if (!streaming || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 256 * 1024) {
      fail("本机语音连接过慢，请重新开启监听。");
      socket.close();
      return;
    }
    socket.send(data);
  };
};

export {};
