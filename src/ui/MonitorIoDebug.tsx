import { useRef, useState } from "react";
import { controlBlueprintRun, ioActionLabels, writeIoSetting } from "../sim/ioDebug";
import { IO_DEBUG_URL, type IoPointStatus } from "../sim/types";
import { Button, Notice } from "./common";
import { IoSwitch } from "./IoSwitch";

function DebugPoint({ point }: { point: IoPointStatus }) {
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef(false);
  const label = ioActionLabels.get(point.action) ?? point.action;

  async function toggle(value: boolean) {
    if (pending.current) return;
    pending.current = true;
    setWriting(true);
    setProblem("");
    try {
      await writeIoSetting("/io-points/" + point.address + "/override", "PUT", { value });
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法更新调试点。");
    } finally {
      pending.current = false;
      setWriting(false);
    }
  }

  return <li>
    <div className="monitor-io-row">
      <div>
        <strong>{label}</strong>
        <code>{point.address}</code>
      </div>
      <IoSwitch label={point.address + " " + label} enabled={point.active}
        disabled={writing} onChange={value => void toggle(value)} />
    </div>
    {problem && <Notice>{problem}</Notice>}
  </li>;
}

export function MonitorIoDebug({
  points,
  blueprintRunning,
}: {
  points: readonly IoPointStatus[];
  blueprintRunning?: boolean;
}) {
  const [stopping, setStopping] = useState(false);

  async function stopBlueprint() {
    if (stopping) return;
    setStopping(true);
    try {
      await controlBlueprintRun("stop");
    } finally {
      setStopping(false);
    }
  }

  return <>
    <header className="monitor-io-header">
      <div>
        <h3>模拟信号</h3>
        <p className="monitor-panel-caption">PLC 点位校验已暂停</p>
      </div>
      <a href={IO_DEBUG_URL}>配置点位</a>
    </header>
    {blueprintRunning && (
      <div className="monitor-blueprint-banner" role="status">
        <span>作业蓝图正在驱动 3D 场景，停止蓝图后可单点手动调试。</span>
        <Button tone="soft" disabled={stopping} onClick={() => void stopBlueprint()}>
          {stopping ? "正在停止…" : "停止蓝图"}
        </Button>
      </div>
    )}
    {points.length ? <ul className="monitor-io-points" aria-label="模拟 I/O 点">
      {points.map(point => <DebugPoint key={point.address} point={point} />)}
    </ul> : <p className="monitor-panel-caption">添加 I/O 点并绑定动作，即可在这里模拟开关。</p>}
  </>;
}
