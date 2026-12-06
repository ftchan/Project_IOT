import { useState } from "react";
import { controlBlueprintRun } from "../sim/ioDebug";
import { PLC_START_SIGNAL, type IoPointStatus } from "../sim/types";
import { Button } from "./common";
import { SimulationIoPoints } from "./SimulationIoPoints";

export function MonitorIoDebug({
  points,
  io,
  blueprintRunning,
  blueprintWaiting,
  onOpenBlueprint,
}: {
  points: readonly IoPointStatus[];
  io?: Readonly<Record<string, boolean | number>>;
  blueprintRunning?: boolean;
  blueprintWaiting?: boolean;
  onOpenBlueprint(): void;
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
      <Button tone="soft" onClick={onOpenBlueprint}>编辑作业蓝图</Button>
    </header>
    {(blueprintWaiting || blueprintRunning) && (
      <div className="monitor-blueprint-banner" role="status">
        <span>{blueprintWaiting
          ? `选择模拟机器人 ${PLC_START_SIGNAL} 的有效状态启动，或在运行栏触发。`
          : "使用「等待模拟 I/O」时，先设置唯一的 OK 或 NG，再开启视觉检测完成信号。"}</span>
        <Button tone="soft" disabled={stopping} onClick={() => void stopBlueprint()}>
          {stopping ? "正在停止…" : "停止蓝图"}
        </Button>
      </div>
    )}
    <SimulationIoPoints points={points} io={io} />
  </>;
}
