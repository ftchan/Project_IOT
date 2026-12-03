import * as Blockly from "blockly";
import {
  Check,
  ChevronDown,
  Database,
  LocateFixed,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  registerWorkcellBlocks,
  WORKCELL_DARK_THEME,
  WORKCELL_THEME,
  WORKCELL_TOOLBOX,
} from "../blueprint/blocklyBlocks";
import { getEffectiveTheme, subscribeTheme } from "./theme";
import {
  compileWorkspace,
  createDefaultWorkspaceState,
  updateConveyorBlocks,
} from "../blueprint/compiler";
import {
  isRobotIoAddress,
  PLC_MEMORY_MAP,
  SIMULATION_IO_POINT_PRESETS,
  ROBOT_IO_MAP,
  type PlcMemoryArea,
  type RobotIoArea,
} from "../blueprint/plcMemoryMap";
import type { BlueprintProgram } from "../blueprint/types";
import { PLC_PLAN_INPUT, PLC_OUTPUT, type Operation } from "../scene/document";
import {
  controlBlueprintRun,
  ioActionLabels,
  saveRemoteBlueprint,
  writeIoSetting,
} from "../sim/ioDebug";
import {
  IO_ACTIONS,
  PLC_START_SIGNAL,
  STEPS,
  type ConveyorDirection,
  type ConveyorDirections,
  type IoPointStatus,
} from "../sim/types";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { Button, Notice, Panel, deviceLabels, liveOperationLabel } from "./common";
import { IoSwitch } from "./IoSwitch";
import "./blueprint.css";

const noPoints: IoPointStatus[] = [];
const defaultDirections: ConveyorDirections = { infeed: "forward", uv: "forward" };
const conveyorRows: readonly {
  key: keyof ConveyorDirections;
  label: string;
  forwardHint: string;
  reverseHint: string;
}[] = [
  { key: "infeed", label: "普通传送带", forwardHint: "+Z → -Z", reverseHint: "-Z → +Z" },
  { key: "uv", label: "UV 灯传送带", forwardHint: "+X → -X", reverseHint: "-X → +X" },
];
const directionChoices: readonly { value: ConveyorDirection; label: string }[] = [
  { value: "forward", label: "正向" },
  { value: "reverse", label: "反向" },
];
const plcMemoryFilters: readonly { id: "ALL" | PlcMemoryArea; label: string }[] = [
  { id: "ALL", label: "全部" },
  { id: "I", label: "I 输入" },
  { id: "Q", label: "Q 输出" },
  { id: "M", label: "M 标志" },
  { id: "V", label: "V 存储" },
];
const robotIoFilters: readonly { id: "ALL" | RobotIoArea; label: string }[] = [
  { id: "ALL", label: "全部" },
  { id: "DI", label: "DI 机器人输入" },
  { id: "DO", label: "DO 机器人输出" },
];

export interface BlueprintProps {
  feed: TelemetryFeed;
  plan: Operation[];
  update(plan: Operation[]): void;
  saved: boolean;
  onSave(): void;
  onOpenSimulation(): void;
}

export function Blueprint({
  feed,
  plan,
  update,
  saved,
  onSave,
  onOpenSimulation,
}: BlueprintProps) {
  const status = useSyncExternalStore(feed.subscribe, feed.getWorkcell);
  const connection = useSyncExternalStore(feed.subscribe, feed.getConnection);
  const online = connection === "online" && status !== null;
  const debugEnabled = status?.ioDebugEnabled ?? false;
  const directions = status?.blueprintDirections ?? defaultDirections;
  const points = status?.blueprintIoPoints ?? noPoints;
  const startActive = points.find(point => point.address === PLC_START_SIGNAL)?.active ?? false;
  const simulation = debugEnabled ? status?.blueprintRun : undefined;
  const awaitingStart = simulation?.state === "waiting";
  const showSimulationControls = simulation && simulation.state !== "idle";
  const usedActions = useMemo(() => new Set(points.map(point => point.action)), [points]);

  const blocklyHost = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<Blockly.WorkspaceSvg | null>(null);
  const trashButtonRef = useRef<HTMLButtonElement>(null);
  const pointerPos = useRef({ x: -1, y: -1 });
  const initializedFromServer = useRef(false);
  const updatePlanRef = useRef(update);
  updatePlanRef.current = update;

  const [zoomPercent, setZoomPercent] = useState(88);
  const [hasSelection, setHasSelection] = useState(false);
  const [draggingOverTrash, setDraggingOverTrash] = useState(false);

  const [program, setProgram] = useState<BlueprintProgram>(() =>
    status?.blueprint ?? { version: 1, loop: false, steps: [] },
  );
  const [dirty, setDirty] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [syncProblem, setSyncProblem] = useState("");

  // 蓝图仿真设置
  const [writing, setWriting] = useState(false);
  const [ioAddress, setIoAddress] = useState("");
  const [ioAction, setIoAction] = useState("");
  const [ioProblem, setIoProblem] = useState("");
  const [sideTab, setSideTab] = useState<"operation" | "memory" | "steps">("operation");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [ioPointsExpanded, setIoPointsExpanded] = useState(false);
  const [ioDomain, setIoDomain] = useState<"plc" | "robot">("plc");
  const [plcArea, setPlcArea] = useState<"ALL" | PlcMemoryArea>("ALL");
  const [robotArea, setRobotArea] = useState<"ALL" | RobotIoArea>("ALL");
  const [memoryQuery, setMemoryQuery] = useState("");

  const totalDuration = useMemo(
    () => program.steps.reduce((sum, step) => sum + Math.max(0.2, step.duration), 0),
    [program.steps],
  );
  const connectStartMessage = `将动作连接到 PLC ${PLC_START_SIGNAL} 启动积木下方。`;
  let statusMessage = syncMessage || (saved ? `启动条件为模拟 PLC ${PLC_START_SIGNAL} 上升沿。` : "蓝图有未同步的更改。");
  if (dirty) statusMessage = "蓝图有未同步的更改。";
  else if (awaitingStart) statusMessage = startActive
    ? `${PLC_START_SIGNAL} 已为 1，请先切回 0 再置 1。`
    : `等待模拟 PLC ${PLC_START_SIGNAL} 从 0 变 1。`;
  else if (simulation?.state === "running") statusMessage = "蓝图仿真运行中。";
  if (!program.steps.length) statusMessage = connectStartMessage;

  const filteredPlcMemory = useMemo(() => {
    const q = memoryQuery.trim().toLowerCase();
    return PLC_MEMORY_MAP.filter(entry => {
      if (plcArea !== "ALL" && entry.area !== plcArea) return false;
      if (!q) return true;
      return (
        entry.address.toLowerCase().includes(q) ||
        entry.name.toLowerCase().includes(q) ||
        entry.group.toLowerCase().includes(q) ||
        (entry.linkedRobot?.toLowerCase().includes(q) ?? false) ||
        (entry.note?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [plcArea, memoryQuery]);

  const filteredRobotIo = useMemo(() => {
    const q = memoryQuery.trim().toLowerCase();
    return ROBOT_IO_MAP.filter(entry => {
      if (robotArea !== "ALL" && entry.area !== robotArea) return false;
      if (!q) return true;
      return (
        entry.address.toLowerCase().includes(q) ||
        entry.name.toLowerCase().includes(q) ||
        entry.group.toLowerCase().includes(q) ||
        (entry.linkedPlc?.toLowerCase().includes(q) ?? false) ||
        (entry.note?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [robotArea, memoryQuery]);

  function recompileFromWorkspace(markDirty: boolean) {
    const ws = workspaceRef.current;
    if (!ws) return;
    const savedState = Blockly.serialization.workspaces.save(ws) as Record<string, unknown>;
    const compiled = compileWorkspace(ws, savedState);
    setProgram(compiled.program);
    updatePlanRef.current(compiled.workPlan);
    if (markDirty) {
      setDirty(true);
      setSyncMessage("");
    }
  }

  function loadWorkspaceState(state: Record<string, unknown>, markDirty: boolean) {
    const ws = workspaceRef.current;
    if (!ws) return;
    if (!markDirty) Blockly.Events.disable();
    try {
      ws.clear();
      Blockly.serialization.workspaces.load(state, ws);
      updateConveyorBlocks(ws);
    } finally {
      if (!markDirty) Blockly.Events.enable();
    }
    ws.scroll(16, 12);
    recompileFromWorkspace(markDirty);
  }

  useEffect(() => {
    const host = blocklyHost.current;
    if (!host) return;
    registerWorkcellBlocks();
    const workspace = Blockly.inject(host, {
      toolbox: WORKCELL_TOOLBOX,
      theme: getEffectiveTheme() === "dark" ? WORKCELL_DARK_THEME : WORKCELL_THEME,
      renderer: "zelos",
      grid: { spacing: 22, length: 2, colour: "#a8a8a3", snap: true },
      zoom: { controls: false, wheel: true, startScale: 0.88, maxScale: 1.6, minScale: 0.45, scaleSpeed: 1.15 },
      trashcan: false,
      move: { scrollbars: { horizontal: true, vertical: true }, drag: true, wheel: true },
    });
    const unsubscribeTheme = subscribeTheme(() => {
      workspace.setTheme(getEffectiveTheme() === "dark" ? WORKCELL_DARK_THEME : WORKCELL_THEME);
    });
    workspaceRef.current = workspace;
    // Close the flyout automatically after dragging a block or clicking the workspace.
    const flyout = workspace.getFlyout();
    if (flyout) flyout.autoClose = true;

    const initialState =
      (status?.blueprint?.workspace as Record<string, unknown> | undefined) ??
      createDefaultWorkspaceState();
    initializedFromServer.current = Boolean(status?.blueprint?.workspace);
    loadWorkspaceState(initialState, false);
    setZoomPercent(Math.round(workspace.scale * 100));

    let dragging = false;
    const isOverTrash = (x: number, y: number) => {
      const rect = trashButtonRef.current?.getBoundingClientRect();
      if (!rect) return false;
      const pad = 10;
      return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
    };

    const onPointerMove = (event: PointerEvent) => {
      pointerPos.current = { x: event.clientX, y: event.clientY };
      if (dragging) setDraggingOverTrash(isOverTrash(event.clientX, event.clientY));
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });

    const onWorkspaceChange = (event: Blockly.Events.Abstract) => {
      if (event.type === Blockly.Events.VIEWPORT_CHANGE) {
        setZoomPercent(Math.round(workspace.scale * 100));
        return;
      }
      if (event.type === Blockly.Events.SELECTED) {
        const selected = Blockly.common.getSelected();
        setHasSelection(Boolean(selected && "isDeletable" in selected && typeof selected.isDeletable === "function" && selected.isDeletable()));
        return;
      }
      if (event.type === Blockly.Events.BLOCK_DRAG) {
        const dragEvent = event as Blockly.Events.BlockDrag;
        if (dragEvent.isStart) {
          dragging = true;
        } else {
          dragging = false;
          setDraggingOverTrash(false);
          const { x, y } = pointerPos.current;
          if (dragEvent.blockId && isOverTrash(x, y)) {
            const dragged = workspace.getBlockById(dragEvent.blockId);
            if (dragged?.isDeletable()) {
              dragged.dispose(true, true);
              setHasSelection(false);
            }
          }
        }
        return;
      }
      if (event.isUiEvent) return;
      recompileFromWorkspace(true);
    };
    workspace.addChangeListener(onWorkspaceChange);

    const resizeObserver = new ResizeObserver(() => {
      Blockly.svgResize(workspace);
    });
    resizeObserver.observe(host);

    return () => {
      unsubscribeTheme();
      window.removeEventListener("pointermove", onPointerMove);
      resizeObserver.disconnect();
      workspace.removeChangeListener(onWorkspaceChange);
      workspace.dispose();
      workspaceRef.current = null;
    };
    // Mount Blockly once; subsequent server hydration handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ws = workspaceRef.current;
    if (!ws) return;
    const frame = requestAnimationFrame(() => Blockly.svgResize(ws));
    return () => cancelAnimationFrame(frame);
  }, [sidebarOpen]);

  useEffect(() => {
    if (initializedFromServer.current || dirty) return;
    const remoteState = status?.blueprint?.workspace;
    if (remoteState && workspaceRef.current) {
      initializedFromServer.current = true;
      loadWorkspaceState(remoteState, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.blueprint?.workspace, dirty]);

  async function saveBlueprintToAll(prepare = false) {
    if (syncing || preparing) return;
    setSyncProblem("");
    setSyncMessage("");
    const ws = workspaceRef.current;
    let currentProgram = program;
    if (ws) {
      const savedState = Blockly.serialization.workspaces.save(ws) as Record<string, unknown>;
      const compiled = compileWorkspace(ws, savedState);
      currentProgram = compiled.program;
      setProgram(currentProgram);
      update(compiled.workPlan);
    }
    if (prepare && !currentProgram.steps.length) {
      setSyncProblem(connectStartMessage);
      return;
    }

    onSave();
    if (prepare) {
      setPreparing(true);
      setIoProblem("");
    } else setSyncing(true);
    try {
      if (online) {
        await saveRemoteBlueprint(currentProgram);
        if (prepare) {
          await controlBlueprintRun("start", { loop: currentProgram.loop });
          setDirty(false);
          return;
        }
        setDirty(false);
        setSyncMessage("已保存蓝图及仿真点位");
      } else {
        setSyncProblem("本机服务离线，已保存到浏览器但尚未同步到后端。");
      }
    } catch (cause) {
      setSyncProblem(cause instanceof Error ? cause.message : "无法保存作业蓝图。");
    } finally {
      setSyncing(false);
      setPreparing(false);
    }
  }

  async function writeIo(path: string, method: "POST" | "PUT" | "DELETE", body?: object) {
    if (!online || writing) return false;
    setWriting(true);
    setIoProblem("");
    try {
      const scoped = path === "/io-points" || path === "/conveyor-directions" ||
        (method === "DELETE" && path.startsWith("/io-points/"));
      await writeIoSetting(scoped ? path + "?scope=blueprint" : path, method, body);
      return true;
    } catch (cause) {
      setIoProblem(cause instanceof Error ? cause.message : "无法更新 I/O 设置。");
      return false;
    } finally {
      setWriting(false);
    }
  }

  async function addPoint(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pointAddress = ioAddress.trim().toUpperCase();
    if (!PLC_PLAN_INPUT.test(pointAddress) && !PLC_OUTPUT.test(pointAddress) && !isRobotIoAddress(pointAddress)) {
      setIoProblem("请输入 PLC 或机器人位地址，如 Q8.6、M10.4 或 DO10_3。");
      return;
    }
    if (!ioAction || usedActions.has(ioAction)) {
      setIoProblem("请选择一个尚未绑定的全景动作。");
      return;
    }
    if (await writeIo("/io-points", "POST", { address: pointAddress, action: ioAction })) {
      setIoAddress("");
      setIoAction("");
    }
  }

  async function loadSimulationPoints() {
    if (!online || writing) return;
    setWriting(true);
    setIoProblem("");
    try {
      for (const existing of points) {
        if (existing.address === PLC_START_SIGNAL) continue;
        await writeIoSetting("/io-points/" + existing.address + "?scope=blueprint", "DELETE");
      }
      for (const preset of SIMULATION_IO_POINT_PRESETS) {
        await writeIoSetting("/io-points?scope=blueprint", "POST", {
          address: preset.address,
          action: preset.action,
        });
      }
    } catch (cause) {
      setIoProblem(cause instanceof Error ? cause.message : "载入点表预设失败。");
    } finally {
      setWriting(false);
    }
  }

  function clearCanvas() {
    loadWorkspaceState(
      {
        blocks: {
          languageVersion: 0,
          blocks: [{ type: "workcell_start", id: "start-main", x: 310, y: 24, fields: { MODE: "ONCE" } }],
        },
      },
      true,
    );
  }

  function zoomWorkspace(delta: 1 | -1) {
    const ws = workspaceRef.current;
    if (!ws) return;
    ws.zoomCenter(delta);
    setZoomPercent(Math.round(ws.scale * 100));
  }

  function resetZoom() {
    const ws = workspaceRef.current;
    if (!ws) return;
    ws.setScale(0.88);
    ws.scroll(16, 12);
    setZoomPercent(Math.round(ws.scale * 100));
  }

  function locateWorkspace() {
    const ws = workspaceRef.current;
    if (!ws) return;
    ws.zoomToFit();
    if (ws.scale > 1.05) ws.setScale(1.0);
    setZoomPercent(Math.round(ws.scale * 100));
  }

  function deleteSelectedBlock() {
    const selected = Blockly.common.getSelected();
    if (selected && "isDeletable" in selected && typeof selected.isDeletable === "function" && selected.isDeletable()) {
      (selected as Blockly.BlockSvg).dispose(true, true);
      setHasSelection(false);
    }
  }

  return (
    <div className="blueprint-workbench" data-sidebar-collapsed={!sidebarOpen}>
      <form
        id="work-plan-form"
        hidden
        onSubmit={event => {
          event.preventDefault();
          void saveBlueprintToAll(false);
        }}
      />
      <Panel className="blueprint-canvas-panel" role="region" aria-labelledby="blueprint-heading">
        <header className="blueprint-toolbar">
          <div className="blueprint-toolbar-title">
            <h2 id="blueprint-heading">可视化作业蓝图</h2>
            <span className="blueprint-meta-pill">
              {program.steps.length} 步 · {totalDuration.toFixed(1)}s · {program.loop ? "循环" : "单次"}
            </span>
          </div>
          <div className="blueprint-toolbar-actions">
            <div className="blueprint-action-group" role="group" aria-label="画布模板">
              <Button
                tone="plain"
                icon={<Sparkles size={14} />}
                onClick={() => loadWorkspaceState(createDefaultWorkspaceState(), true)}
              >
                标准仿真流程
              </Button>
              <Button tone="plain" icon={<RotateCcw size={14} />} onClick={clearCanvas}>
                清空
              </Button>
            </div>
            <span className="blueprint-toolbar-divider" aria-hidden="true" />
            <div className="blueprint-primary-group" role="group" aria-label="同步与运行">
              <Button
                tone="soft"
                icon={<Check size={14} />}
                disabled={syncing || preparing}
                onClick={() => void saveBlueprintToAll(false)}
              >
                {syncing ? "同步中…" : "保存并同步"}
              </Button>
              <Button
                tone="accent"
                icon={<Play size={14} />}
                disabled={syncing || preparing || !program.steps.length || !debugEnabled || !online}
                title={debugEnabled ? `保存后等待模拟 PLC ${PLC_START_SIGNAL} 上升沿` : "请先开启 I/O 调试模式"}
                onClick={() => void saveBlueprintToAll(true)}
              >
                {preparing ? "准备中…" : `保存并等待 ${PLC_START_SIGNAL}`}
              </Button>
            </div>
            <span className="blueprint-toolbar-divider" aria-hidden="true" />
            <Button
              tone="plain"
              className="blueprint-sidebar-toggle"
              aria-pressed={!sidebarOpen}
              aria-label={sidebarOpen ? "收起右侧真实作业栏" : "展开右侧真实作业栏"}
              title={sidebarOpen ? "收起右侧真实作业栏" : "展开右侧真实作业栏"}
              icon={sidebarOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
              onClick={() => setSidebarOpen(open => !open)}
            />
          </div>
        </header>

        <div className="blueprint-canvas-stage">
          <div className="blueprint-blockly-host" ref={blocklyHost} aria-label="Blockly 积木流程编辑区" />
          <div className="blueprint-canvas-dock" role="toolbar" aria-label="画布视图与编辑控制">
            <button
              ref={trashButtonRef}
              type="button"
              className="blueprint-dock-btn blueprint-dock-trash"
              data-drop-active={draggingOverTrash || undefined}
              disabled={!hasSelection && !draggingOverTrash}
              aria-label="删除选中积木（或拖拽积木至此）"
              title="删除选中积木（也可直接拖拽积木到此图标上）"
              onClick={deleteSelectedBlock}
            >
              <Trash2 size={15} aria-hidden="true" />
            </button>
            <span className="blueprint-dock-divider" aria-hidden="true" />
            <button
              type="button"
              className="blueprint-dock-btn"
              aria-label="缩小画布"
              title="缩小"
              onClick={() => zoomWorkspace(-1)}
            >
              <ZoomOut size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="blueprint-dock-scale"
              aria-label="重置缩放比例"
              title="点击复位至默认缩放"
              onClick={resetZoom}
            >
              {zoomPercent}%
            </button>
            <button
              type="button"
              className="blueprint-dock-btn"
              aria-label="放大画布"
              title="放大"
              onClick={() => zoomWorkspace(1)}
            >
              <ZoomIn size={15} aria-hidden="true" />
            </button>
            <span className="blueprint-dock-divider" aria-hidden="true" />
            <button
              type="button"
              className="blueprint-dock-btn"
              aria-label="定位全部积木居中"
              title="定位居中"
              onClick={locateWorkspace}
            >
              <LocateFixed size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="blueprint-footer-status">
          <span id="blueprint-start-status" role="status">
            {syncProblem || (awaitingStart && ioProblem) || statusMessage}
          </span>
          {showSimulationControls && <div className="blueprint-start-controls">
            {awaitingStart && <>
              <code>PLC {PLC_START_SIGNAL}</code>
              <IoSwitch label={`模拟 PLC ${PLC_START_SIGNAL} 启动输入`} description="blueprint-start-status"
                enabled={startActive} disabled={!online || writing || syncing || preparing || dirty}
                onChange={value => void writeIo(`/io-points/${PLC_START_SIGNAL}/override`, "PUT", { value })} />
            </>}
            <Button tone="soft" onClick={onOpenSimulation}>查看仿真</Button>
          </div>}
        </div>
      </Panel>

      {sidebarOpen && <Panel className="blueprint-sidebar" role="region" aria-label="真实作业与 I/O 点表">
        <Tabs
          value={sideTab}
          onValueChange={value => {
            if (value === "operation" || value === "memory" || value === "steps") setSideTab(value);
          }}
          className="blueprint-sidebar-tabs"
        >
          <TabsList className="blueprint-sidebar-tabs-list" aria-label="蓝图侧栏">
            <TabsTrigger value="operation">真实作业</TabsTrigger>
            <TabsTrigger value="memory">I/O 点表</TabsTrigger>
            <TabsTrigger value="steps">步骤 ({program.steps.length})</TabsTrigger>
          </TabsList>

          <TabsContent value="operation" className="blueprint-sidebar-scroll">
            <section className="blueprint-section" aria-label="IO 调试模式">
              <div className="blueprint-section-head">
                <h3>IO 调试模式</h3>
                <IoSwitch
                  label="IO调试"
                  enabled={debugEnabled}
                  disabled={!online || writing}
                  onChange={enabled => void writeIo("/io-debug", "PUT", { enabled })}
                />
              </div>
              <p className="blueprint-section-note">
                {debugEnabled
                  ? "实时采集已暂停。可在全景监控切换模拟信号并运行蓝图。"
                  : "开启后会暂停实时采集，并启用全景监控的模拟信号。"}
              </p>
              {debugEnabled && (
                <a className="blueprint-monitor-link" href="#monitor?panel=io-debug">
                  <span>前往全景监控 I/O 调试面板</span>
                  <span aria-hidden="true">→</span>
                </a>
              )}
            </section>

            <section className="blueprint-section" aria-label="传送带方向">
              <div className="blueprint-section-head">
                <h3>传送带方向</h3>
              </div>
              <div className="blueprint-direction-list">
                {conveyorRows.map(row => {
                  const current = directions[row.key];
                  return (
                    <div key={row.key} className="blueprint-direction-row">
                      <div className="blueprint-direction-meta">
                        <strong>{row.label}</strong>
                        <small>{current === "forward" ? row.forwardHint : row.reverseHint}</small>
                      </div>
                      <div className="blueprint-direction-segment" role="group" aria-label={row.label + "方向"}>
                        {directionChoices.map(choice => {
                          const selected = current === choice.value;
                          return (
                            <button
                              key={choice.value}
                              type="button"
                              className="blueprint-seg-btn"
                              aria-pressed={selected}
                              disabled={!online || writing || selected}
                              onClick={() => void writeIo("/conveyor-directions", "PUT", { [row.key]: choice.value })}
                            >
                              {choice.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="blueprint-section" aria-label="I/O 调试点位">
              <div className="blueprint-section-head">
                <button
                  type="button"
                  className="blueprint-collapse-trigger"
                  aria-expanded={ioPointsExpanded}
                  onClick={() => setIoPointsExpanded(open => !open)}
                >
                  <span>I/O 调试点位</span>
                  <span className="blueprint-count-badge">{points.length}/{IO_ACTIONS.length}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
                <Button
                  tone="soft"
                  icon={<Database size={13} />}
                  disabled={!online || writing}
                  onClick={() => void loadSimulationPoints()}
                >
                  载入点表
                </Button>
              </div>
              {!ioPointsExpanded ? (
                points.length ? (
                  <div className="blueprint-io-chips" aria-label="已绑定地址概览">
                    {points.map(point => (
                      <code key={point.address} title={ioActionLabels.get(point.action) ?? point.action}>
                        {point.address}
                      </code>
                    ))}
                  </div>
                ) : (
                  <p className="blueprint-section-note">暂无点位，可点击「载入点表」或点击标题展开添加。</p>
                )
              ) : (
                <>
                  <form className="blueprint-io-compact-form" onSubmit={event => void addPoint(event)}>
                    <Input
                      placeholder="Q8.6"
                      aria-label="IO 地址"
                      value={ioAddress}
                      maxLength={10}
                      spellCheck={false}
                      autoComplete="off"
                      disabled={!online || writing}
                      onChange={event => setIoAddress(event.target.value)}
                    />
                    <Select value={ioAction} onValueChange={setIoAction} disabled={!online || writing}>
                      <SelectTrigger aria-label="全景动作">
                        <SelectValue placeholder="选择动作" />
                      </SelectTrigger>
                      <SelectContent>
                        {IO_ACTIONS.map(item => (
                          <SelectItem key={item.id} value={item.id} disabled={usedActions.has(item.id)}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      type="submit"
                      tone="accent"
                      aria-label="添加 I/O 点"
                      icon={<Plus size={14} />}
                      disabled={!online || writing || usedActions.size === IO_ACTIONS.length}
                    />
                  </form>
                  {ioProblem && <Notice>{ioProblem}</Notice>}
                  {points.length ? (
                    <ul className="blueprint-io-list" aria-label="已绑定 I/O 点位">
                      {points.map(point => (
                        <li key={point.address}>
                          <div className="blueprint-io-item-main">
                            <code>{point.address}</code>
                            <span>{ioActionLabels.get(point.action) ?? point.action}</span>
                          </div>
                          {point.address !== PLC_START_SIGNAL && <Button
                            tone="plain"
                            disabled={!online || writing}
                            aria-label={"移除 " + point.address}
                            icon={<Trash2 size={14} />}
                            onClick={() => void writeIo("/io-points/" + point.address, "DELETE")}
                          />}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="blueprint-section-note">暂无绑定点位，可点击「载入点表」一键映射。</p>
                  )}
                </>
              )}
            </section>

            <section className="blueprint-section" aria-label="现场设备接入">
              <div className="blueprint-section-head">
                <h3>现场接入状态</h3>
              </div>
              <dl className="blueprint-status-grid">
                <div>
                  <dt>PLC I/O</dt>
                  <dd data-state={status?.plc}>
                    <i aria-hidden="true" />
                    {status ? deviceLabels[status.plc] : "—"}
                  </dd>
                </div>
                <div>
                  <dt>机器人</dt>
                  <dd data-state={status?.abb}>
                    <i aria-hidden="true" />
                    {status ? deviceLabels[status.abb] : "—"}
                  </dd>
                </div>
              </dl>
              <p className="blueprint-section-note">{liveOperationLabel(status)}</p>
            </section>
          </TabsContent>

          <TabsContent value="memory" className="blueprint-sidebar-memory">
            <div className="blueprint-memory-sticky">
              <div className="blueprint-io-domain-switch" role="group" aria-label="切换 PLC 或机器人点表">
                <button
                  type="button"
                  className="blueprint-domain-btn"
                  aria-pressed={ioDomain === "plc"}
                  onClick={() => setIoDomain("plc")}
                >
                  <span>PLC I/O</span>
                  <small>I / Q / M / V</small>
                </button>
                <button
                  type="button"
                  className="blueprint-domain-btn"
                  data-domain="robot"
                  aria-pressed={ioDomain === "robot"}
                  onClick={() => setIoDomain("robot")}
                >
                  <span>机器人 I/O</span>
                  <small>DI / DO</small>
                </button>
              </div>
              <div className="blueprint-memory-search-row">
                <Label htmlFor="plc-memory-search" className="sr-only">
                  {ioDomain === "plc" ? "搜索 PLC 地址或注解" : "搜索机器人 DI/DO 地址或注解"}
                </Label>
                <Input
                  id="plc-memory-search"
                  placeholder={ioDomain === "plc" ? "搜索 PLC 地址或设备（如 Q8.6、红外）" : "搜索机器人 DI/DO 或功能（如 DO10_3、喷胶）"}
                  value={memoryQuery}
                  onChange={event => setMemoryQuery(event.target.value)}
                />
                {memoryQuery && (
                  <button
                    type="button"
                    className="blueprint-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setMemoryQuery("")}
                  >
                    清空
                  </button>
                )}
              </div>
              {ioDomain === "plc" ? (
                <>
                  <div className="blueprint-memory-filters" role="group" aria-label="PLC 存储区筛选">
                    {plcMemoryFilters.map(filter => (
                      <button
                        key={filter.id}
                        type="button"
                        className="blueprint-filter-pill"
                        aria-pressed={plcArea === filter.id}
                        onClick={() => setPlcArea(filter.id)}
                      >
                        {filter.label}
                      </button>
                    ))}
                  </div>
                  <div className="blueprint-memory-meta">
                    <span>点击 PLC I/Q 项自动填入调试点位</span>
                    <span>共 {filteredPlcMemory.length} 项</span>
                  </div>
                </>
              ) : (
                <>
                  <div className="blueprint-memory-filters" role="group" aria-label="机器人 I/O 方向筛选">
                    {robotIoFilters.map(filter => (
                      <button
                        key={filter.id}
                        type="button"
                        className="blueprint-filter-pill"
                        data-domain="robot"
                        aria-pressed={robotArea === filter.id}
                        onClick={() => setRobotArea(filter.id)}
                      >
                        {filter.label}
                      </button>
                    ))}
                  </div>
                  <div className="blueprint-memory-meta">
                    <span>DSQC652 · 点击联线项可填入对应 PLC I/Q</span>
                    <span>共 {filteredRobotIo.length} 项</span>
                  </div>
                </>
              )}
            </div>
            {ioDomain === "plc" ? (
              filteredPlcMemory.length ? (
                <ul className="blueprint-memory-list" aria-label="PLC 存储区点位列表">
                  {filteredPlcMemory.map(entry => {
                    const fillable = entry.area === "I" || entry.area === "Q";
                    return (
                      <li key={entry.address}>
                        <button
                          type="button"
                          className="blueprint-memory-card"
                          data-fillable={fillable || undefined}
                          onClick={() => {
                            if (fillable) {
                              setIoAddress(entry.address);
                              setIoPointsExpanded(true);
                              setSideTab("operation");
                            }
                          }}
                        >
                          <div className="blueprint-memory-card-top">
                            <code>{entry.address}</code>
                            <strong>{entry.name}</strong>
                            <span className="blueprint-memory-group">{entry.group}</span>
                          </div>
                          {(entry.linkedRobot || entry.note) && (
                            <div className="blueprint-memory-card-sub">
                              {entry.linkedRobot && (
                                <span className="blueprint-link-tag" data-domain="robot">
                                  {entry.area === "Q" ? `→ 机器人 ${entry.linkedRobot}` : `← 机器人 ${entry.linkedRobot}`}
                                </span>
                              )}
                              {entry.note && <p className="blueprint-memory-note">{entry.note}</p>}
                            </div>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="blueprint-memory-empty">
                  <p className="blueprint-section-note">当前筛选条件下无匹配 PLC 点位。</p>
                  <Button
                    tone="soft"
                    onClick={() => {
                      setPlcArea("ALL");
                      setMemoryQuery("");
                    }}
                  >
                    重置筛选
                  </Button>
                </div>
              )
            ) : filteredRobotIo.length ? (
              <ul className="blueprint-memory-list" aria-label="机器人 DI/DO 点位列表">
                {filteredRobotIo.map(entry => {
                  const fillable = Boolean(entry.linkedPlc);
                  return (
                    <li key={entry.address}>
                      <button
                        type="button"
                        className="blueprint-memory-card"
                        data-domain="robot"
                        data-fillable={fillable || undefined}
                        onClick={() => {
                          if (entry.linkedPlc) {
                            setIoAddress(entry.linkedPlc);
                            setIoPointsExpanded(true);
                            setSideTab("operation");
                          }
                        }}
                      >
                        <div className="blueprint-memory-card-top">
                          <code data-domain="robot">{entry.address}</code>
                          <strong>{entry.name}</strong>
                          <span className="blueprint-memory-group">{entry.area === "DI" ? "输入" : "输出"}</span>
                        </div>
                        {(entry.linkedPlc || entry.note) && (
                          <div className="blueprint-memory-card-sub">
                            {entry.linkedPlc && (
                              <span className="blueprint-link-tag" data-domain="plc">
                                {entry.area === "DI" ? `← PLC ${entry.linkedPlc}` : `→ PLC ${entry.linkedPlc}`}
                              </span>
                            )}
                            {entry.note && <p className="blueprint-memory-note">{entry.note}</p>}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="blueprint-memory-empty">
                <p className="blueprint-section-note">当前筛选条件下无匹配机器人点位。</p>
                <Button
                  tone="soft"
                  onClick={() => {
                    setRobotArea("ALL");
                    setMemoryQuery("");
                  }}
                >
                  重置筛选
                </Button>
              </div>
            )}
          </TabsContent>

          <TabsContent value="steps" className="blueprint-sidebar-scroll">
            <section className="blueprint-section" aria-label="已编译工艺步骤">
              <div className="blueprint-section-head">
                <h3>执行序列</h3>
                <span className="blueprint-count-badge">
                  {program.steps.length} 步 · {totalDuration.toFixed(1)}s
                </span>
              </div>
              {program.steps.length > 0 && <p className="blueprint-section-note">
                模拟 PLC <code>{PLC_START_SIGNAL}</code> 从 0 变 1 后开始执行。
              </p>}
              {program.steps.length ? (
                <ol className="blueprint-step-list">
                  {program.steps.map((step, index) => {
                    const signals = [...new Set([step.outputAddress, step.inputAddress, step.address, ...(step.feedbackAddresses ?? [])].filter(
                      (item): item is string => Boolean(item),
                    ))];
                    return (
                      <li key={step.id} className="blueprint-step-item">
                        <span className="blueprint-step-index">{index + 1}</span>
                        <div className="blueprint-step-copy">
                          <strong>{step.label}</strong>
                          {step.inspectionMode && <span className="blueprint-section-note">
                            {step.inspectionMode === "io" ? "等待模拟 I/O" : `模拟 ${step.inspectionMode.toUpperCase()}`}
                          </span>}
                          {!!signals.length && (
                            <div className="blueprint-step-signals">
                              {signals.map(sig => {
                                const robotSig = isRobotIoAddress(sig);
                                return (
                                  <code key={sig} data-domain={robotSig ? "robot" : "plc"}>
                                    {robotSig ? "机器人" : "PLC"} {sig}
                                  </code>
                                );
                              })}
                            </div>
                          )}
                        </div>
                        <span className="blueprint-step-duration">{step.duration.toFixed(1)}s</span>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <p className="blueprint-section-note">{connectStartMessage}</p>
              )}
            </section>

            <section className="blueprint-section" aria-label="工序 I/O 点位映射汇总">
              <div className="blueprint-section-head">
                <h3>工序 I/O 点位映射</h3>
                <span className="blueprint-count-badge">I / M → Q / DO</span>
              </div>
              <ul className="blueprint-stage-map-list">
                {STEPS.map(step => {
                  const row = plan.find(item => item.stage === step.id);
                  return (
                    <li key={step.id} className="blueprint-stage-map-row">
                      <span>{step.label}</span>
                      <div className="blueprint-stage-map-codes">
                        <code>{row?.input || "—"}</code>
                        <span aria-hidden="true">→</span>
                        <code>{row?.output || "—"}</code>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          </TabsContent>
        </Tabs>
      </Panel>}
    </div>
  );
}
