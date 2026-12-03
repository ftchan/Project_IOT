import { useEffect, useState } from "react";
import { Panel, ResultBadge } from "./common";
import { visionHostPoints } from "../sim/workcellIo";

const bits = [
  ...visionHostPoints.map(point => ({ address: point.address, label: point.label, direction: "本机 → PLC" })),
  ...[["M10.0", "PLC 视觉检测完成"], ["M10.1", "PLC 视觉结果 OK"],
    ["I3.6", "机器人 UV 上带交接"], ["Q8.4", "UV 光源输出"]]
    .map(([address, label]) => ({ address, label, direction: "PLC → 本机" })),
];
const transmissionLabel = {
  queued: "等待写入 PLC", sent: "PLC 已接受写入", failed: "PLC 写入失败",
  expired: "工件或连接已切换，写入已结束", "read-only": "PLC 只读模式",
};

interface Handoff {
  cycleId: string | null;
  inspectionId: string | null;
  verdict: "ok" | "ng" | "review" | null;
  expected: Record<string, number> | null;
  readback: Record<string, number | boolean | null>;
  transmission?: { inspectionId: string; state: keyof typeof transmissionLabel; error?: string } | null;
}

export function QualityHandoff() {
  const [data, setData] = useState<Handoff | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let next: number;
    async function read() {
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]);
        const response = await fetch("/api/v1/vision/plc-handoff", { signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const value: Handoff = await response.json();
        if (!abort.signal.aborted) { setData(value); setError(false); }
      } catch {
        if (!abort.signal.aborted) { setData(null); setError(true); }
      } finally {
        if (!abort.signal.aborted) next = window.setTimeout(read, 500);
      }
    }
    void read();
    return () => { abort.abort(); clearTimeout(next); };
  }, []);
  return <Panel className="operation-panel" aria-label="PLC 质量交接核对">
    <h2>PLC 质量交接核对</h2>
    <p>{error ? "读取失败，正在重试" : data?.cycleId ? "当前工件 " + data.cycleId + (data.inspectionId ? " · " + data.inspectionId : " · 等待本次拍照") : "等待 PLC 工件进入质检工序"}
      {data?.verdict && <> · <ResultBadge result={data.verdict} /></>}</p>
    {data?.transmission && <p role="status">
      {data.transmission.inspectionId} · {transmissionLabel[data.transmission.state]}
      {data.transmission.error && ` · ${data.transmission.error}`}
    </p>}
    <table className="handoff-readings"><thead><tr><th>工程点位</th><th>方向</th><th>本机待写值</th><th>PLC 实际上报</th></tr></thead>
      <tbody>{bits.map(({ address, label, direction }) => {
        const expected = data?.expected?.[address];
        const observed = data?.readback[address];
        return <tr key={address}><th>{label} <code>{address}</code></th><td>{direction}</td><td>{expected ?? "—"}</td>
          <td>{observed == null ? "未上报" : Number(observed)}{expected != null && observed != null && expected !== Number(observed) && " · 不一致"}</td></tr>;
      })}</tbody>
    </table>
    <small>质检数据对应当前 PCB。成品或废料结局以机器人 go_shuchu=5/6 为准。</small>
  </Panel>;
}
