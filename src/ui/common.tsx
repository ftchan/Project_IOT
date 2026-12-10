import {
  Box,
  CodeXml,
  LayoutGrid,
  Moon,
  Network,
  RotateCcw,
  Sun,
  Waypoints,
  Workflow,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button as LibraryButton } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import robotArmIcon from "../assets/robot-arm.png";
import { PLC_START_SIGNAL, PLC_STOP_SIGNAL } from "../sim/types";
import { ROBOT_STATE_SIGNAL } from "../sim/workcellIo";
import type { AbbLiveData, Capture, DeviceStatus, WorkcellStatus, WorkpieceEnd } from "../sim/types";
import type { Connection } from "../sim/useTelemetry";
import { getEffectiveTheme, subscribeTheme, toggleTheme } from "./theme";

export const workspaceTabs = [
  { id: "monitor", label: "全景监控", icon: LayoutGrid },
  { id: "replay", label: "轨迹点云", icon: Waypoints },
  { id: "editor", label: "场景编辑", icon: Box },
  { id: "blueprint", label: "作业蓝图", icon: Workflow },
  { id: "communication", label: "后端通信", icon: Network },
] as const;
export type Workspace = (typeof workspaceTabs)[number]["id"] | "developer";
export type Route = Workspace | "vision" | "exchange";
export type Mode = "following" | "paused" | "replay";

export const developerTools = [
  { id: "operation", label: "真实作业" },
  { id: "camera", label: "USB 相机" },
  { id: "presets", label: "质检结果预设" },
  { id: "photo", label: "照片质检" },
  { id: "comparison", label: "同图调参" },
  { id: "history", label: "质检历史" },
  { id: "speech", label: "语音回复" },
] as const;
export type DeveloperTool = (typeof developerTools)[number]["id"];

interface ButtonProps extends ComponentProps<"button"> {
  tone?: "soft" | "accent" | "plain";
  icon?: ReactNode;
  children?: ReactNode;
}

export function Button({
  tone = "soft",
  icon,
  children,
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <LibraryButton
      variant={
        tone === "accent" ? "default" : tone === "plain" ? "ghost" : "secondary"
      }
      type={type}
      className={"button button-" + tone + " " + className}
      {...props}
    >
      {icon}
      {children}
    </LibraryButton>
  );
}

export function Panel({
  className = "",
  ...props
}: ComponentProps<typeof Card>) {
  return <Card className={"workcell-panel " + className} {...props} />;
}

export function ViewportTools({
  trace,
  onTrace,
  onReset,
  traceLabel = "TCP 轨迹",
}: {
  trace: boolean;
  onTrace(): void;
  onReset(): void;
  traceLabel?: string;
}) {
  return (
    <Panel
      className="viewport-tools"
      role="group"
      aria-label="场景工具"
    >
      <Button tone="plain" aria-pressed={trace} onClick={onTrace}>
        <span className="viewport-tool-icon" aria-hidden="true">
          <Zap />
        </span>
        <span>{traceLabel}</span>
      </Button>
      <Button tone="plain" onClick={onReset}>
        <span className="viewport-tool-icon" aria-hidden="true">
          <RotateCcw />
        </span>
        <span>复位视角</span>
      </Button>
    </Panel>
  );
}

export function StatusBadge({
  tone,
  children,
  dot = true,
}: {
  tone: string;
  children: ReactNode;
  dot?: boolean;
}) {
  return (
    <Badge variant="secondary" className={"badge badge-" + tone}>
      {dot && <i aria-hidden="true" />}
      {children}
    </Badge>
  );
}

export const RESULT_TEXT: Record<Capture["result"], string> = {
  ok: "OK / 合格",
  ng: "NG / 不合格",
  located: "已定位",
};

export function ResultBadge({
  result,
  label,
}: {
  result: Capture["result"];
  label?: string;
}) {
  return (
    <StatusBadge tone={result === "located" ? "ok" : result}>{label ?? RESULT_TEXT[result]}</StatusBadge>
  );
}

const beijingDateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function formatBeijingDateTime(date: Date, precision: "minute" | "second" = "second") {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    beijingDateTime.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  const localMinute = `${year}.${month}.${day} ${hour}:${minute}`;
  return precision === "minute" ? localMinute : `${localMinute}:${second}`;
}

function ThemeToggle() {
  const theme = useSyncExternalStore(subscribeTheme, getEffectiveTheme);
  const isDark = theme === "dark";

  function handleClick(event: MouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || rect.left + rect.width / 2;
    const y = event.clientY || rect.top + rect.height / 2;
    toggleTheme({ x, y });
  }

  return (
    <button
      type="button"
      className="topbar-icon-btn"
      aria-pressed={isDark}
      aria-label={isDark ? "切换浅色主题" : "切换深色主题"}
      title={isDark ? "切换浅色主题" : "切换深色主题"}
      onClick={handleClick}
    >
      {isDark ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
    </button>
  );
}

const connectionLabels: Record<Connection, string> = {
  connecting: "系统连接中",
  online: "系统运行正常",
  offline: "系统连接中断",
};

export const deviceLabels: Record<DeviceStatus, string> = {
  waiting: "等待接入",
  online: "数据在线",
  stale: "数据超时",
};

export function abbOpModeInfo(opMode?: string | null): { label: string; code: string; tone: "active" | "warn" | "standby" } {
  switch ((opMode ?? "").toUpperCase()) {
    case "AUTO":
      return { label: "自动模式", code: "AUTO", tone: "active" };
    case "MANR":
      return { label: "手动限速", code: "MANR", tone: "warn" };
    case "MANF":
      return { label: "手动全速", code: "MANF", tone: "warn" };
    case "MANUAL":
      return { label: "手动模式", code: "MANUAL", tone: "warn" };
    case "AUTO_CH":
      return { label: "切换自动中", code: "AUTO_CH", tone: "warn" };
    case "MANF_CH":
      return { label: "切换全速中", code: "MANF_CH", tone: "warn" };
    case "INIT":
      return { label: "初始化", code: "INIT", tone: "standby" };
    default:
      return { label: opMode ? opMode : "未读取", code: opMode ? opMode.toUpperCase() : "—", tone: "standby" };
  }
}

export function formatJointAngle(angle?: number) {
  return angle === undefined ? "—" : (angle > 0 ? "+" : "") + angle.toFixed(1) + "°";
}

export function abbCtrlStateInfo(ctrlState?: string | null): { label: string; code: string; tone: "active" | "warn" | "standby" } {
  switch ((ctrlState ?? "").toLowerCase()) {
    case "motoron":
      return { label: "电机上电", code: "MOTOR ON", tone: "active" };
    case "motoroff":
      return { label: "电机断电", code: "MOTOR OFF", tone: "standby" };
    case "guardstop":
      return { label: "安全门停止", code: "GUARD STOP", tone: "warn" };
    case "emergencystop":
      return { label: "急停触发", code: "E-STOP", tone: "warn" };
    case "emergencystopreset":
      return { label: "急停复位中", code: "E-STOP RST", tone: "warn" };
    case "sysfail":
      return { label: "系统故障", code: "SYS FAIL", tone: "warn" };
    case "init":
      return { label: "初始化", code: "INIT", tone: "standby" };
    default:
      return { label: ctrlState ? ctrlState : "未读取", code: ctrlState ? ctrlState.toUpperCase() : "—", tone: "standby" };
  }
}

export function workpieceEndLabel(end: WorkpieceEnd) {
  if (end.status === "stopped") return "作业强制结束";
  if (end.status === "completed") return "作业已结束";
  return `PCB ${end.status.toUpperCase()} · 作业完成`;
}

export function liveOperationLabel(status: WorkcellStatus | null, abbLive?: AbbLiveData | null) {
  if (!status) return "等待工作站连接";
  if (status.ioDebugEnabled && status.blueprintRun?.state === "waiting") {
    return status.blueprintRun.waitingFor ?? `等待模拟 机器人 ${PLC_START_SIGNAL} 启动`;
  }
  if (status.ioDebugEnabled && status.blueprintRun?.state === "running") return "作业蓝图模拟运行中";
  if (status.ioDebugEnabled && status.blueprintRun?.state === "paused") return "作业蓝图已暂停";
  if (status.ioDebugEnabled) return "I/O 调试中，真实设备采集已暂停";
  if (status.liveStopped) return `PLC ${PLC_STOP_SIGNAL}=0，急停已触发`;
  if (status.liveEnd?.status === "completed" && !status.liveRunning) return "龙门已放板，等待下一块进料";
  if (status.liveEnd?.source === "manual-reject" && !status.liveRunning) return "已放入废料盒，等待下一块进料";
  if ((status.liveEnd?.status === "ok" || status.liveEnd?.status === "ng") && !status.liveRunning) {
    const value = status.liveEnd.status === "ok" ? 5 : 6;
    const signal = status.liveMode === "auto" ? `${ROBOT_STATE_SIGNAL} ${value}→1` : `${ROBOT_STATE_SIGNAL}=${value}`;
    return `${signal} · ${workpieceEndLabel(status.liveEnd)}，等待下一块进料`;
  }
  if (status.liveMode === "manual" && status.plc === "online") {
    return status.liveRunning ? "手动作业进行中" : "手动模式，等待 PLC 工序信号";
  }
  if (status.blueprintRun?.mode === "plc") {
    if (status.blueprintRun.state === "running") return "PLC 信号驱动蓝图作业中";
    if (status.blueprintRun.state === "paused" && status.blueprintRun.waitingFor) return status.blueprintRun.waitingFor;
    if (status.blueprintRun.state === "waiting" && status.blueprintRun.waitingFor) return status.blueprintRun.waitingFor;
    if (status.plc === "online" && status.blueprintRun.waitingFor) return status.blueprintRun.waitingFor;
  }
  if (status.liveRunning) return "真实作业进行中";
  if (status.robotMode === "manual") return "机器人手动模式，正在同步实机动作";
  if (status.liveMode === "auto" && status.plc === "online") {
    return `自动模式，等待 ${ROBOT_STATE_SIGNAL} 进入 1–6`;
  }
  if (status.abb === "online") {
    const mode = abbOpModeInfo(abbLive?.opMode);
    const exec = abbLive?.running ? "RAPID 运行中" : "RAPID 待机";
    return `机器人在线 │ ${mode.label} │ ${exec}`;
  }
  if (!status.planValid) return "等待配置 PLC I/O 点位";
  if (status.missingPoints.length || status.unlinkedStage)
    return "等待匹配 PLC I/O 点位";
  return "等待 PLC I/O 和机器人数据";
}

export function Header({
  workspace,
  connection,
  workcell,
  abbLive,
  inert,
}: {
  workspace: Workspace;
  connection: Connection;
  workcell: WorkcellStatus | null;
  abbLive?: AbbLiveData | null;
  inert?: boolean;
}) {
  const headerRef = useRef<HTMLElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const live = connection === "online" && workcell;
  const abbMode = abbOpModeInfo(abbLive?.opMode);
  const status = live
    ? workcell.ioDebugEnabled && workcell.blueprintRun?.state === "running"
      ? "蓝图模拟中"
      : workcell.ioDebugEnabled
        ? workcell.blueprintRun?.state === "waiting" ? `等待模拟 ${PLC_START_SIGNAL}` : "I/O 调试中"
        : workcell.blueprintRun?.mode === "plc" && workcell.blueprintRun.state === "running"
          ? "PLC 联动中"
          : workcell.liveStopped
            ? "PLC 已停止"
            : workcell.liveEnd && workcell.liveEnd.status !== "stopped"
              ? workpieceEndLabel(workcell.liveEnd)
              : workcell.liveRunning
                ? workcell.liveMode === "manual" ? "手动作业中" : "真实作业中"
                : workcell.liveMode === "manual" || workcell.robotMode === "manual"
                  ? "手动模式"
                  : workcell.liveMode === "auto" && workcell.plc === "online"
                    ? "等待自动作业启动"
                    : workcell.abb === "online" ? `机器人 ${abbMode.label}` : "等待现场数据"
    : connectionLabels[connection];

  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const syncHeaderHeight = () => {
      const h = Math.ceil(header.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty("--header", `${h}px`);
    };
    syncHeaderHeight();
    const observer = new ResizeObserver(syncHeaderHeight);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const nav = navigation.current;
    const active = nav?.querySelector('[data-state="active"]');
    if (!nav || !active) return;
    const viewport = nav.getBoundingClientRect();
    const tab = active.getBoundingClientRect();
    nav.scrollLeft +=
      Math.max(0, tab.right - viewport.right) +
      Math.min(0, tab.left - viewport.left);
  }, [workspace]);

  const connectionState =
    live && !workcell.liveReady && workcell.abb !== "online" && !workcell.ioDebugEnabled
      ? "connecting"
      : connection;

  return (
    <header ref={headerRef} className="topbar" inert={inert}>
      <div className="ef-tri topbar-tri" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <div className="topbar-bar">
        <div className="brand">
          <span className="brand-seal" aria-hidden="true">
            <img className="brand-mark" src={robotArmIcon} alt="" />
          </span>
          <div className="brand-copy">
            <strong>
              <span className="brand-product">
                <span className="brand-code">PCBA</span> 数字孪生系统
              </span>
            </strong>
          </div>
        </div>
        <nav ref={navigation} aria-label="主导航">
          <TabsList className="workspace-tabs" aria-label="工作台页面">
            {workspaceTabs.map(({ id, label, icon: Icon }) => (
              <TabsTrigger key={id} value={id}>
                <Icon aria-hidden="true" />
                <span>{label}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </nav>
        <div className="topbar-details">
          <span
            className="topbar-status"
            data-connection={connectionState}
            role="status"
            title="实时数据连接状态"
          >
            <span className="topbar-status-dot" aria-hidden="true" />
            {status}
          </span>
          <ThemeToggle />
          <a
            href="#developer"
            className="topbar-developer topbar-icon-btn"
            aria-label="开发者模式"
            title="开发者模式"
            aria-current={workspace === "developer" ? "page" : undefined}
          >
            <CodeXml aria-hidden="true" />
          </a>
        </div>
      </div>
    </header>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <Alert className="notice" data-flag="注意">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}
