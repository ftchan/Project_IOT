import { useEffect, useState } from "react";
import { LINE_API, type Cycle } from "../sim/types";
import { time } from "../vision/presentation";
import "./cycle-comparison.css";

const destinations = { uv: "UV 入口", finished: "成品区", reject: "废料区" };
type RoutingState = Pick<Cycle, "destination" | "routingConflict" | "routingEvents">;

export function RoutingEvidence({ cycle }: { cycle: RoutingState }) {
  const receipts = cycle.routingEvents ?? [];
  return <div className="cycle-routing">
    <strong>{cycle.destination ? "实际去向 · " + destinations[cycle.destination] : "去向待确认"}</strong>
    {cycle.routingConflict && <p role="alert">分流反馈与判定或其他到位记录冲突，请核对实体工位。</p>}
    {receipts.length > 0 && <details><summary>设备反馈（{receipts.length}）</summary>
      <ol>{receipts.map(event => <li key={event.source + "/" + event.eventId}>
        <time dateTime={event.observedAt}>{time(event.observedAt)}</time>
        <span>{event.source.toUpperCase()} · {event.phase === "accepted" ? "已接收判定" : "已到位"} · {destinations[event.destination]}</span>
      </li>)}</ol></details>}
  </div>;
}

export function LiveRoutingEvidence({ workpiece, inspectionId }: { workpiece: string; inspectionId: string }) {
  const [state, setState] = useState<RoutingState>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const url = LINE_API + "/routing/" + encodeURIComponent(workpiece) + "?" + new URLSearchParams({ inspectionId });
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const result: RoutingState = await response.json();
        if (!controller.signal.aborted) { setState(result); setFailed(false); }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [workpiece, inspectionId]);
  if (failed) return <p role="status">分流反馈暂不可用</p>;
  return state ? <RoutingEvidence cycle={state} /> : <p role="status">正在读取分流反馈…</p>;
}
