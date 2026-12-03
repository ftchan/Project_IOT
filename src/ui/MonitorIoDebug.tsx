import { useRef, useState } from "react";
import { controlBlueprintRun, ioActionLabels, writeIoSetting } from "../sim/ioDebug";
import { IO_DEBUG_URL, PLC_START_SIGNAL, type IoPointStatus } from "../sim/types";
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
  blueprintWaiting,
}: {
  points: readonly IoPointStatus[];
  blueprintRunning?: boolean;
  blueprintWaiting?: boolean;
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
        <p className="monitor-panel-caption">真实设备采集已暂停</p>
      </div>
      <a href={IO_DEBUG_URL}>配置点位</a>
    </header>
    {(blueprintWaiting || blueprintRunning) && (
      <div className="monitor-blueprint-banner" role="status">
        <span>{blueprintWaiting
          ? `将模拟 PLC ${PLC_START_SIGNAL} 从关切到开，启动作业蓝图。`
          : "使用「等待模拟 I/O」时，先设置唯一的 OK 或 NG，再开启视觉检测完成信号。"}</span>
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
