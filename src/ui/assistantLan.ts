import type { AssistantContext } from "./assistantLink";

export type LanRole = "workspace" | "companion";
export type LanAction = { control: "voice" | "disconnect"; id: string };
export type LanStatus = {
  screens?: { id: string; address: string; voice: boolean }[];
  viewer?: AssistantContext;
  revision?: number;
  message: string;
  disconnected?: boolean;
};
export type Output = "main" | "display" | "both";

const offKey = "iot.assistant.lan.off";

export function localHost() {
  return ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
}

export function displayRoute() {
  return new URLSearchParams(window.location.hash.split("?")[1]).has("lan") || !localHost();
}

export function defaultLan(role: LanRole) {
  if (role === "companion") {
    if (displayRoute()) return true;
    if (new URLSearchParams(window.location.hash.split("?")[1]).has("workspace")) return false;
  }
  try { return localHost() && !window.sessionStorage.getItem(offKey); }
  catch { return localHost(); }
}

export function saveLan(enabled: boolean) {
  try {
    if (enabled) window.sessionStorage.removeItem(offKey);
    else window.sessionStorage.setItem(offKey, "1");
  } catch { /* Keep the setting in memory. */ }
}

export interface LinkChannel<T> {
  manage?(action: LanAction): void;
  postMessage(packet: T): void;
  onmessage: ((event: MessageEvent<T>) => void) | null;
  close(): void;
}

export function openLan<T>(role: LanRole, status: (value: LanStatus) => void,
  disconnect: () => void, discover: () => void): LinkChannel<T> {
  let socket: WebSocket | undefined;
  let retry: number | undefined;
  let heartbeat: number | undefined;
  let delay = 1000;
  let ready = false;
  let info: LanStatus = { message: "" };
  function update(change: Partial<LanStatus>) {
    info = { ...info, ...change };
    status(info);
  }
  const main = role === "workspace";
  const channel: LinkChannel<T> = {
    onmessage: null,
    manage(action) { if (main && ready && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(action)); },
    postMessage(packet) {
      if (ready && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(packet));
    },
    close() {
      window.clearTimeout(retry);
      window.clearInterval(heartbeat);
      const old = socket;
      socket = undefined;
      old?.close();
    },
  };
  function connect() {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = socket = new WebSocket(`${protocol}//${window.location.host}/ws/v1/assistant-link?role=${role}`);
    let seen = Date.now();
    const lost = (code = 0) => {
      if (socket !== ws) return;
      socket = undefined;
      ready = false;
      window.clearInterval(heartbeat);
      ws.close();
      disconnect();
      info = { message: "" };
      if (code === 4403) {
        status({ message: "主屏已断开此副屏。", disconnected: true });
        return;
      }
      status({ message: code === 4410 ? "等待工作站开启局域网双屏…" : code === 4409 ? "已有其他窗口连接，正在重试…" : "连接中断，正在自动重连…" });
      retry = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    };
    heartbeat = window.setInterval(() => {
      if (Date.now() - seen >= 10000) lost();
      else if (ready && ws.readyState === WebSocket.OPEN) ws.send('{"control":"heartbeat"}');
    }, 2500);
    ws.onclose = event => lost(event.code);
    ws.onmessage = event => {
      if (socket !== ws) return;
      seen = Date.now();
      const packet = JSON.parse(event.data);
      switch (packet.control) {
        case "registered":
        case "voice":
          ready = true;
          delay = 1000;
          update({ viewer: undefined, message: main ? "等待副屏连接" : "正在连接主屏…" });
          discover();
          break;
        case "viewer":
          ready = true;
          delay = 1000;
          disconnect();
          update({ viewer: packet.context, message: "同步查看" });
          break;
        case "snapshot":
          if (info.viewer) update({ viewer: packet.context });
          break;
        case "history":
          if (info.viewer) update({ revision: (info.revision ?? 0) + 1 });
          break;
        case "screens": update({ screens: packet.screens }); break;
        case "left":
          disconnect();
          update({ message: "等待语音副屏连接" });
          break;
        case "alive": break;
        default: channel.onmessage?.({ data: packet } as MessageEvent<T>);
      }
    };
  }
  status({ message: "正在连接工作站…" });
  connect();
  return channel;
}
