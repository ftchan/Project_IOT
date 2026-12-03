import { AlertTriangle, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { BlueprintLiveTelemetry } from "../blueprint/types";
import type { AbbLiveData, Cycle, Frame, PlcBits, PlcRegisters, Vec3, WorkcellStatus, TracePoint } from "../sim/types";
import type { SceneBundle } from "./document";
import { Runtime, type Framing, type Tool, type Transform } from "./Runtime";
import { Button, Panel } from "../ui/common";

interface Props {
  bundle: SceneBundle;
  runtime: RefObject<Runtime | null>;
  editing: boolean;
  framing: Framing;
  framingRail: HTMLElement | null;
  monitorLoading: boolean;
  selected: readonly string[];
  tool: Tool;
  snap: boolean;
  trace: boolean;
  readFrame: () => Frame | null;
  readIo: () => WorkcellStatus | null;
  readAbbLive?: () => AbbLiveData | null;
  readPlcRegisters?: () => PlcRegisters | null;
  readPlcIo?: () => PlcBits | null;
  onBlueprintTelemetry?(telemetry: BlueprintLiveTelemetry | null): void;
  history: Cycle | null;
  stageSamples: readonly Frame[];
  stageTracePoints: readonly TracePoint[];
  onSelect(id: string | null, multiple: boolean): void;
  onTransform(id: string, value: Transform): void;
  onAsset(id: string, spot?: Vec3): void;
  onReferencePoint(id: string, point: Vec3): void;
  onMonitorEntry(ready: boolean): void;
  onMonitorProgress(loaded: number, total: number): void;
  onMonitorRetry(): void;
}

export function SceneCanvas(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [status, setStatus] = useState({ loaded: 0, total: 0, error: "" });
  const [attempt, setAttempt] = useState(0);
  const { runtime, bundle, editing, framing, framingRail, selected, tool, snap, trace, readFrame, history, stageSamples, stageTracePoints } = props;
  const robotOnly = framing === "trace";
  const matteFinish = framing !== "default";
  useEffect(() => {
    if (!host.current) return;
    try {
      runtime.current = new Runtime(host.current, {
        onSelect: (id, multiple) => latest.current.onSelect(id, multiple),
        onTransform: (id, value) => latest.current.onTransform(id, value),
        onAsset: (id, spot) => latest.current.onAsset(id, spot),
        onReferencePoint: (id, point) => latest.current.onReferencePoint(id, point),
        readIo: () => latest.current.readIo()?.ioPoints,
        readConveyorDirections: () => {
          const workcell = latest.current.readIo();
          return workcell?.ioDebugEnabled ? workcell.blueprintDirections : workcell?.conveyorDirections;
        },
        readAbbLive: () => latest.current.readAbbLive?.() ?? null,
        readAutomaticActive: () => latest.current.readIo()?.liveRunning ?? false,
        readLiveCycleId: () => latest.current.readIo()?.liveCycleId ?? null,
        readPlcRegisters: () => latest.current.readPlcRegisters?.() ?? null,
        readPlcIo: () => latest.current.readPlcIo?.() ?? null,
        readBlueprint: () => {
          const workcell = latest.current.readIo();
          return workcell
            ? {
                ioDebugEnabled: workcell.ioDebugEnabled,
                program: workcell.blueprint,
                run: workcell.blueprintRun,
              }
            : undefined;
        },
        onBlueprintTelemetry: telemetry => latest.current.onBlueprintTelemetry?.(telemetry),
        onLoad: (loaded, total, error = "") => {
          setStatus(current =>
            current.loaded === loaded && current.total === total && current.error === error ? current : { loaded, total, error });
          const current = latest.current;
          if (current.framing !== "monitor") return;
          current.onMonitorProgress(loaded, total);
          if (error) current.onMonitorEntry(false);
        },
        canPrepareMonitorIntro: () => latest.current.monitorLoading,
        onMonitorReady: () => {
          if (latest.current.framing === "monitor") latest.current.onMonitorEntry(true);
        },
      });
    } catch {
      setStatus({ loaded: 0, total: 0, error: "无法初始化 WebGL 2，请启用图形加速后重试" });
      if (latest.current.framing === "monitor") latest.current.onMonitorEntry(false);
    }
    return () => {
      runtime.current?.dispose();
      runtime.current = null;
    };
  }, [runtime, attempt]);
  useEffect(() => { runtime.current?.setFraming(framing); }, [runtime, framing, attempt]);
  useEffect(() => { runtime.current?.setEditor(editing, selected, tool, snap); }, [runtime, editing, selected, tool, snap, attempt]);
  useEffect(() => { void runtime.current?.setBundle(bundle, robotOnly, matteFinish); }, [runtime, bundle, robotOnly, matteFinish, attempt]);
  useEffect(() => { runtime.current?.setFramingRail(framingRail); }, [runtime, framingRail, attempt]);
  useEffect(() => { runtime.current?.setPresentation(readFrame, history, trace); }, [runtime, readFrame, history, trace, attempt]);
  useEffect(() => { runtime.current?.setStageSamples(stageSamples, stageTracePoints); }, [runtime, stageSamples, stageTracePoints, attempt]);

  const loading = status.loaded < status.total && !props.monitorLoading;
  function retry() {
    if (framing === "monitor") props.onMonitorRetry();
    setAttempt(n => n + 1);
  }
  return <>
    <div className="world" ref={host} />
    {(loading || status.error) && <Panel className="world-message" role={status.error ? "alert" : "status"}>
      {status.error ? <AlertTriangle size={17} /> : <LoaderCircle size={17} className="spin" />}
      {status.error || "加载 3D 模型 " + status.loaded + " / " + status.total}
      {status.error && <Button onClick={retry}>重试</Button>}
    </Panel>}
  </>;
}
