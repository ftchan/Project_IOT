export type Report = { id: string; text: string; operation: boolean; engine: "system" | "backend"; speed: number };
type Receipt = "queued" | "started" | "played" | "failed";
export type ReportPacket =
  | { type: "report"; report: Report }
  | { type: "ack"; id: string; receipt: Receipt }
  | { type: "cancel"; id: string };
export type ReportPlayer = (report: Report, started: () => void, finish: (played: boolean) => void,
  signal: AbortSignal) => void;

export function reportDelivery(post: (packet: ReportPacket) => void, player: () => ReportPlayer | undefined) {
  const pending = new Map<string, (receipt: Receipt) => void>();
  const received = new Map<string, { receipt: Receipt; controller: AbortController }>();

  function send(report: Report, started: () => void, finish: (played: boolean) => void, signal: AbortSignal) {
    const { id } = report;
    let began = false;
    const retry = window.setTimeout(() => post({ type: "report", report }), 1200);
    let timer = window.setTimeout(cancel, 3500);
    function cancel() {
      post({ type: "cancel", id });
      ack("failed");
    }
    function ack(receipt: Receipt) {
      if (!pending.has(id)) return;
      window.clearTimeout(retry);
      window.clearTimeout(timer);
      if (receipt === "queued" || receipt === "started") {
        if (receipt === "started" && !began) {
          began = true;
          started();
          signal.removeEventListener("abort", cancel);
        }
        timer = window.setTimeout(cancel, began ? 180000 : 30000);
        return;
      }
      pending.delete(id);
      signal.removeEventListener("abort", cancel);
      // A disconnect after playback starts must not replay the sentence on the main screen.
      finish(receipt === "played" || began);
    }
    pending.set(id, ack);
    signal.addEventListener("abort", cancel, { once: true });
    post({ type: "report", report });
  }

  function receive(packet: ReportPacket) {
    if (packet.type === "ack") return pending.get(packet.id)?.(packet.receipt);
    if (packet.type === "cancel") return received.get(packet.id)?.controller.abort();
    const { report } = packet;
    const { id } = report;
    const existing = received.get(id);
    if (existing) return post({ type: "ack", id, receipt: existing.receipt });
    const entry = { receipt: "queued" as Receipt, controller: new AbortController() };
    received.set(id, entry);
    function reply(receipt: Receipt) {
      if (!received.has(id)) return;
      entry.receipt = receipt;
      post({ type: "ack", id, receipt });
      if (received.size > 128) {
        for (const [key, item] of received) {
          if (item.receipt === "played" || item.receipt === "failed") received.delete(key);
          if (received.size <= 96) break;
        }
      }
    }
    const play = player();
    if (!play) return reply("failed");
    reply("queued");
    play(report, () => reply("started"), ok => reply(ok ? "played" : "failed"), entry.controller.signal);
  }

  function reset() {
    for (const ack of pending.values()) ack("failed");
    const entries = [...received.values()];
    received.clear();
    for (const entry of entries) if (entry.receipt === "queued" || entry.receipt === "started") entry.controller.abort();
  }
  return { send, receive, reset };
}
