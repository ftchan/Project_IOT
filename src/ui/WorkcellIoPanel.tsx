import { useState, useSyncExternalStore, type FormEvent } from "react";
import { writeIoSetting } from "../sim/ioDebug";
import { canDebugManualPoint, WORKCELL_POINTS, type WorkcellPoint } from "../sim/workcellIo";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { Button, Notice, Panel } from "./common";

const modeLabel = { manual: "手动", auto: "自动", both: "手动 / 自动", unverified: "模式待确认" };
const directionLabel = { read: "PLC → 本机", write: "本机 → PLC", candidate: "PLC → 本机 · 写入待联调" };
const components = [...new Set(WORKCELL_POINTS.map(point => point.component))];

function RegisterOverride({ label, value, disabled, onApply }: {
  label: string;
  value?: number;
  disabled: boolean;
  onApply(value: number): void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget).get("value");
    if (typeof input === "string" && input.trim() && Number.isFinite(Number(input))) onApply(Number(input));
  }

  return <form onSubmit={submit} className="point-override-controls">
    <input type="number" step="any" required name="value" defaultValue={value} aria-label={label} disabled={disabled} />
    <Button type="submit" tone="plain" disabled={disabled}>应用</Button>
  </form>;
}

export function WorkcellIoPanel({ feed }: { feed: TelemetryFeed }) {
  const status = useSyncExternalStore(feed.subscribe, feed.getWorkcell);
  const plc = useSyncExternalStore(feed.subscribe, feed.getPlcIO);
  const registers = useSyncExternalStore(feed.subscribe, feed.getPlcRegisters);
  const [component, setComponent] = useState("");
  const [filter, setFilter] = useState("current");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const manual = status?.plc === "online" && status.liveMode === "manual" && !status.ioDebugEnabled;
  const activeMode = filter === "current" ? status?.liveMode : filter;
  const values = status?.manualIoOverrides ?? {};
  const visible = WORKCELL_POINTS.filter(point => (!component || point.component === component) &&
    (activeMode !== "manual" && activeMode !== "auto" ||
      point.mode === activeMode || point.mode === "both" || point.mode === "unverified"));

  async function override(address: string, value: boolean | number | null) {
    setPending(true);
    setError("");
    try {
      await writeIoSetting(`/manual-io/${address}/override`, "PUT", { value });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法应用手动 I/O 覆盖。");
    } finally {
      setPending(false);
    }
  }

  function showOverride(point: WorkcellPoint) {
    const value = values[point.address];
    return <div className="point-override-controls">
      {point.address.includes(".") ? <>
        <Button tone="plain" aria-label={`${point.address} 设置为 0`} aria-pressed={value === false} disabled={pending}
          onClick={() => void override(point.address, false)}>0</Button>
        <Button tone="plain" aria-label={`${point.address} 设置为 1`} aria-pressed={value === true} disabled={pending}
          onClick={() => void override(point.address, true)}>1</Button>
      </> : <RegisterOverride key={String(value)} label={`${point.address} 调试值`}
        value={typeof value === "number" ? value : registers?.[point.address]}
        disabled={pending} onApply={number => void override(point.address, number)} />}
      {value !== undefined && <Button tone="plain" disabled={pending}
        onClick={() => void override(point.address, null)}>恢复</Button>}
    </div>;
  }

  return <Panel className="operation-panel" aria-labelledby="workcell-points-heading">
    <h2 id="workcell-points-heading">真实作业点表与手动调试</h2>
    <p className="operation-note">{manual ? "当前为真实手动模式。调试覆盖仅作用于本机三维场景。" :
      "PLC 在线且切到手动模式后，可为三维场景设置本地调试值。"}</p>
    <div className="point-override-controls">
      <label>模式 <select value={filter} onChange={event => setFilter(event.target.value)}>
        <option value="current">跟随现场</option>
        <option value="manual">手动</option>
        <option value="auto">自动</option>
        <option value="all">全部</option>
      </select></label>
      <label>部件 <select value={component} onChange={event => setComponent(event.target.value)}>
        <option value="">全部</option>
        {components.map(name => <option key={name}>{name}</option>)}
      </select></label>
      {manual && Object.keys(values).length > 0 && <Button tone="plain" disabled={pending}
        onClick={() => void override("all", null)}>恢复全部读数</Button>}
      {manual && <a className="operation-monitor-link" href="#monitor">打开全景监控</a>}
    </div>
    {error && <Notice>{error}</Notice>}
    <div className="workcell-point-table">
      <table className="handoff-readings">
        <thead><tr><th>地址</th><th>部件与动作</th><th>适用模式</th><th>数据方向</th><th>PLC 读数</th>
          {manual && <th>本机调试值</th>}</tr></thead>
        <tbody>{visible.map(point => {
          const value = plc?.[point.address] ?? registers?.[point.address];
          return <tr key={point.address}>
            <th scope="row"><code>{point.address}</code></th>
            <td title={point.note}>{point.component} · {point.label}</td>
            <td>{modeLabel[point.mode]}</td><td>{directionLabel[point.direction]}</td>
            <td>{value == null ? "—" : Number(value)}</td>
            {manual && <td>{canDebugManualPoint(point) ? showOverride(point) : "—"}</td>}
          </tr>;
        })}</tbody>
      </table>
    </div>
  </Panel>;
}
