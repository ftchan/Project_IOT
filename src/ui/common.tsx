import { localHost } from "./assistantLan";
import xiaozhiLogo from "../assets/xiaozhi-logo.svg";
import {
  Aperture,
  ArrowUpRight,
  Bot,
  Box,
  ChevronDown,
  LayoutGrid,
  Monitor,
  Network,
  Orbit,
  Workflow,
  FlaskConical,
  Moon,
  RotateCcw,
  Sun,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button as LibraryButton } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PLC_START_SIGNAL, PLC_STOP_SIGNAL } from "../sim/types";
import { ROBOT_STATE_SIGNAL } from "../sim/workcellIo";
import type { AbbLiveData, Capture, DeviceStatus, Frame, PlcBits, WorkcellStatus, WorkpieceEnd } from "../sim/types";
import type { Connection } from "../sim/useTelemetry";
import { AssistantPairing } from "./AssistantPairing";
import { assistantWorkspaceId, companionName, type AssistantLink } from "./assistantLink";
import { getEffectiveTheme, subscribeTheme, toggleTheme } from "./theme";

export const workspaceTabs = [
  { id: "monitor", label: "全景监控" },
  { id: "replay", label: "轨迹点云" },
  { id: "editor", label: "场景编辑" },
  { id: "blueprint", label: "作业蓝图" },
  { id: "communication", label: "后端通信" },
] as const;
const workspaceIcons = {
  monitor: Monitor,
  replay: Orbit,
  editor: Box,
  blueprint: Workflow,
  communication: Network,
} as const;

export type Workspace = (typeof workspaceTabs)[number]["id"] | "developer";
export type Route = Workspace | "vision" | "exchange";
export type Mode = "following" | "paused" | "replay";

export const developerTools = [
  { id: "operation", label: "真实作业", description: "连接 PLC 与机器人，配置点位和 I/O 仿真。" },
  { id: "camera", label: "USB 相机", description: "预览相机画面，拍照并保存质检记录。" },
  { id: "presets", label: "质检结果预设", description: "管理 OK、NG 照片的取图顺序和 PCB 基准图。" },
  { id: "photo", label: "照片质检", description: "上传 PCB 照片或使用内置样本，检测涂胶质量。" },
  { id: "profiles", label: "检测配方", description: "按板型保存实验版本、回滚和验证。实验参数不会改写在线质检或 PLC 判定。" },
  { id: "review", label: "工件对比", description: "按工件编号核对质检、喷胶时长和工序耗时。此页只读，工艺建议来自本机知识库。" },
  { id: "comparison", label: "同图调参", description: "对比同一张原图调参前后的检测结果，不影响现场配方和工件判定。" },
  { id: "history", label: "质检历史", description: "按工件号查找质检记录，查看标注图和测量数据。" },
  { id: "speech", label: "语音回复", description: "文字和语音输入优先匹配整句，再匹配最长的关键词。" },
  { id: "avatar", label: "小智形象", description: "拖动旋转视角，点击小智打招呼。聆听和播报仅演示动作。" },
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
  children,
}: {
  trace: boolean;
  onTrace(): void;
  onReset(): void;
  traceLabel?: string;
  children?: ReactNode;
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
      {children}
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

function ThemeMenuItem() {
  const theme = useSyncExternalStore(subscribeTheme, getEffectiveTheme);
  const isDark = theme === "dark";

  const label = isDark ? "切换到浅色模式" : "切换到深色模式";
  const icon = isDark ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />;

  function handleClick(event: MouseEvent<HTMLElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX || rect.left + rect.width / 2;
    const y = event.clientY || rect.top + rect.height / 2;
    toggleTheme({ x, y });
  }

  return (
    <DropdownMenuItem onClick={handleClick}>
      {icon}
      {label}
    </DropdownMenuItem>
  );
}

function HeaderTools({ inLab, link }: { inLab: boolean; link?: AssistantLink }) {
  const [pairing, setPairing] = useState(false);
  const assistantConnected = link?.connected;
  return <>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger className="topbar-tools" data-active={inLab || undefined}>
        <LayoutGrid size={17} aria-hidden="true" />
        工具
        <ChevronDown size={15} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="topbar-menu" align="end" sideOffset={8} collisionPadding={10}>
        <DropdownMenuGroup aria-labelledby="topbar-smart-tools">
          <DropdownMenuLabel id="topbar-smart-tools">智能工具</DropdownMenuLabel>
          <DropdownMenuItem asChild>
            <a
              href={!localHost() || link?.lan ? "#xiaozhi?lan" : `#xiaozhi?workspace=${encodeURIComponent(assistantWorkspaceId())}`}
              target="_blank"
              rel="noopener"
              title={assistantConnected ? `${companionName}已连接，主屏由小智播报产线` : `在新标签页打开${companionName}，连接后可在副屏对话`}
            >
              <Bot aria-hidden="true" />
              {companionName}
              {assistantConnected && <span className="topbar-status-dot" aria-label="已连接" role="img" />}
              <ArrowUpRight aria-hidden="true" />
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a href="#annotate" target="_blank" rel="noopener" title="在新标签页打开小智 AI 视觉标注">
              <Aperture aria-hidden="true" />
              小智 AI 视觉标注
              <ArrowUpRight aria-hidden="true" />
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <a href="#knowledge" target="_blank" rel="noopener" title="在新标签页打开「小智 AI 工艺知识库」">
              <img src={xiaozhiLogo} width={18} height={18} alt="" />
              小智 AI 工艺知识库
              <ArrowUpRight aria-hidden="true" />
            </a>
          </DropdownMenuItem>
          {link && <DropdownMenuItem onSelect={() => setPairing(true)}>
            <Network aria-hidden="true" />局域网双屏
            {link.lan && <span>{assistantConnected ? "已连接" : "待连接"}</span>}
          </DropdownMenuItem>}
          {localHost() && <DropdownMenuItem asChild>
            <a href="#developer" aria-current={inLab ? "page" : undefined}>
              <FlaskConical aria-hidden="true" />
              AI 实验室
            </a>
          </DropdownMenuItem>}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup aria-labelledby="topbar-appearance">
          <DropdownMenuLabel id="topbar-appearance">外观设置</DropdownMenuLabel>
          <ThemeMenuItem />
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    {pairing && link && <AssistantPairing link={link} close={() => setPairing(false)} />}
  </>;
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
    const signal = `${ROBOT_STATE_SIGNAL} ${value}→1`;
    return `${signal} · ${workpieceEndLabel(status.liveEnd)}，等待下一块进料`;
  }
  if (status.liveMode === "manual" && status.plc === "online") {
    return "手动模式，跟随夹爪反馈";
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

export function isGripperTracking(mode: Mode, frame: Frame | null, workcell: WorkcellStatus | null) {
  return mode === "following" && !frame && workcell?.liveMode === "manual" &&
    !workcell.ioDebugEnabled && !workcell.liveRunning && !workcell.liveEnd;
}

export interface MonitorReadings {
  mode: Mode;
  frame: Frame | null;
  workcell: WorkcellStatus | null;
  abbLive: AbbLiveData | null;
  plcIO: PlcBits | null;
}

export function Header({
  workspace,
  connection,
  workcell,
  abbLive,
  assistantLink,
  inert,
}: {
  workspace: Workspace;
  connection: Connection;
  workcell: WorkcellStatus | null;
  abbLive?: AbbLiveData | null;
  assistantLink?: AssistantLink;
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
    <header ref={headerRef} className="topbar" data-lan={!localHost() || undefined} inert={inert}>
      <div className="topbar-bar">
        <div className="brand">
          <strong>慧眼涂芯 · PCBA 数字孪生系统</strong>
        </div>
        <nav ref={navigation} aria-label="主导航">
          <TabsList className="workspace-tabs" aria-label="工作台页面">
            {workspaceTabs.map(({ id, label }) => {
              if (!localHost() && id !== "monitor" && id !== "replay") return null;
              const Icon = workspaceIcons[id];
              return (
                <TabsTrigger
                  key={id}
                  value={id}
                  onPointerDown={event => { event.currentTarget.dataset.pointerFocus = ""; }}
                  onKeyDown={event => { delete event.currentTarget.dataset.pointerFocus; }}
                  onBlur={event => { delete event.currentTarget.dataset.pointerFocus; }}
                >
                  <Icon aria-hidden="true" />
                  {label}
                </TabsTrigger>
              );
            })}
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
            {!localHost() && "局域网只读 · "}{status}
          </span>
          <HeaderTools inLab={workspace === "developer"} link={assistantLink} />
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
