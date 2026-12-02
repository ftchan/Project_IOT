import { useEffect, useState } from "react";
import { Panel, ResultBadge } from "./common";

const bits = [
  ["M10.4", "视觉检测完成"], ["M10.5", "视觉合格"], ["M10.6", "视觉不合格"],
  ["I3.6", "机器人 UV 上带交接"], ["Q8.4", "UV 光源输出"],
] as const;

interface Handoff {
  cycleId: string | null;
  inspectionId: string | null;
  verdict: "ok" | "ng" | "review" | null;
  expected: Record<string, number> | null;
  readback: Record<string, number | boolean | null>;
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
    <table className="handoff-readings"><thead><tr><th>工程点位</th><th>当前判定期望值</th><th>PLC 实际上报</th></tr></thead>
      <tbody>{bits.map(([address, label]) => {
        const expected = data?.expected?.[address];
        const observed = data?.readback[address];
        return <tr key={address}><th>{label} <code>{address}</code></th><td>{expected ?? "—"}</td>
          <td>{observed == null ? "未上报" : Number(observed)}{expected != null && observed != null && expected !== Number(observed) && " · 不一致"}</td></tr>;
      })}</tbody>
    </table>
    <small>期望值来自当前工件本次质检。实际去向以工件号和质检记录号对应的到位反馈为准。</small>
  </Panel>;
}
