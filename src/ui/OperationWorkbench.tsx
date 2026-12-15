import { Database, Plus, Trash2 } from "lucide-react";
import { QualityHandoff } from "./QualityHandoff";
import { LabPage } from "./LabPage";
import { WorkcellIoPanel } from "./WorkcellIoPanel";
import {
  useEffect,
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
import { isRobotIoAddress, REAL_IO_POINT_PRESETS, REAL_WORK_PLAN } from "../blueprint/plcMemoryMap";
import { formatPlcNumber, gantryAxes, gantryReading } from "../sim/gantryFeedback";
import { PLC_PLAN_INPUT, PLC_OUTPUT, WORK_PLAN_OUTPUT, type Operation } from "../scene/document";
import { ioActionLabels, writeIoSetting } from "../sim/ioDebug";
import {
  IO_ACTIONS,
  LINE_API,
  STEPS,
  type AbbCollectorStatus,
  type ConveyorDirection,
  type ConveyorDirections,
  type IoPointStatus,
  type PlcAccessMode,
  type PlcCollectorStatus,
  type PlcCollectorSummary,
} from "../sim/types";
import type { TelemetryFeed } from "../sim/useTelemetry";
import {
  abbCtrlStateInfo,
  abbOpModeInfo,
  Button,
  Notice,
  Panel,
  deviceLabels,
  liveOperationLabel,
} from "./common";
import { IoSwitch } from "./IoSwitch";
import "./operation.css";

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

const robotEventTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  fractionalSecondDigits: 3, hourCycle: "h23",
});

function RobotEventLog({ events = [] }: Pick<AbbCollectorStatus, "events">) {
  const rows = events.map(event => [robotEventTime.format(event.at), event.source, event.text]);
  const log = rows.map(row => row.join("\t")).join("\n");
  return (
    <details className="operation-webplc">
      <summary>机器人联动记录 <span>最近 {rows.length} 条</span></summary>
      <p className="operation-note">
        按主机采样时间倒序排列。首条采样仅作基准，短于采样间隔的脉冲可能漏记。
        {log && <a className="operation-monitor-link" download="机器人联动记录.txt"
          href={`data:text/plain;charset=utf-8,${encodeURIComponent("\uFEFF" + log)}`}>导出记录</a>}
      </p>
      {log && <pre className="operation-robot-log">{log}</pre>}
    </details>
  );
}

function AbbCollectorPanel({ feed }: { feed: TelemetryFeed }) {
  const abbLive = useSyncExternalStore(feed.subscribe, feed.getAbbLive);
  const [collector, setCollector] = useState<AbbCollectorStatus | null>(null);
  const [url, setUrl] = useState("http://192.168.125.1");
  const [user, setUser] = useState("Default User");
  const [password, setPassword] = useState("");
  const [unit, setUnit] = useState("ROB_1");
  const [task, setTask] = useState("T_ROB1");
  const [tool, setTool] = useState("tool0");
  const [interval, setIntervalSec] = useState("0.4");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [problem, setProblem] = useState("");
  const initialized = useRef(false);

  useEffect(() => {
    let alive = true;
    async function pollStatus() {
      try {
        const res = await fetch(LINE_API + "/abb/collector", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as AbbCollectorStatus;
        if (!alive) return;
        setCollector(data);
        if (!initialized.current) {
          initialized.current = true;
          setUrl(data.url);
          setUser(data.user);
          setUnit(data.unit);
          setTask(data.task);
          setTool(data.tool);
          setIntervalSec(String(data.interval));
        }
      } catch {
        // Keep current state when offline.
      }
    }
    void pollStatus();
    const timer = window.setInterval(() => void pollStatus(), 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  async function save(enabledOverride?: boolean) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    setFeedback("");
    try {
      const payload: Record<string, unknown> = {
        enabled: enabledOverride ?? (collector?.enabled ?? true),
        url: url.trim(),
        user: user.trim(),
        unit: unit.trim() || "ROB_1",
        task: task.trim(),
        tool: tool.trim() || "tool0",
        interval: Number(interval) || 0.4,
      };
      if (password) payload.password = password;
      const res = await fetch(LINE_API + "/abb/collector", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(typeof err?.detail === "string" ? err.detail : "保存机器人采集配置失败。");
      }
      const saved = (await res.json()) as AbbCollectorStatus;
      setCollector(saved);
      setPassword("");
      setFeedback(saved.enabled ? "机器人实时采集已保存并启动。" : "机器人实时采集已停止。");
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "保存机器人采集配置失败。");
    } finally {
      setBusy(false);
    }
  }

  async function testConnection() {
    if (busy) return;
    setBusy(true);
    setProblem("");
    setFeedback("");
    try {
      const payload: Record<string, unknown> = {
        url: url.trim(),
        user: user.trim(),
        unit: unit.trim() || "ROB_1",
        task: task.trim(),
        tool: tool.trim() || "tool0",
      };
      if (password) payload.password = password;
      const res = await fetch(LINE_API + "/abb/collector/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(typeof err?.detail === "string" ? err.detail : "连接机器人控制器失败。");
      }
      const result = (await res.json()) as {
        latencyMs: number;
        opMode?: string;
        ctrlState?: string;
        signalCount: number;
        program?: string;
        line?: number;
        programLines: number;
        shared?: boolean;
        warning?: string;
      };
      const mode = abbOpModeInfo(result.opMode);
      const ctrl = abbCtrlStateInfo(result.ctrlState);
      setFeedback(
        `${result.shared ? "主机采集正常" : "连接成功"}（${result.latencyMs} ms）│ ${mode.label} │ ${ctrl.label} │ DI/DO ${result.signalCount} 路 │ 程序 ${result.program || "—"}` +
        (result.line ? ` LN ${result.line}` : "") +
        (result.programLines ? `（${result.programLines} 行源码）` : "") +
        (!result.shared && result.warning ? ` · ${result.warning}` : ""),
      );
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "连接机器人控制器失败。");
    } finally {
      setBusy(false);
    }
  }

  const modeInfo = abbOpModeInfo(abbLive?.opMode);
  const ctrlInfo = abbCtrlStateInfo(abbLive?.ctrlState);

  return (
    <Panel
      className="operation-panel operation-abb"
      data-connected={collector?.connected || undefined}
      aria-labelledby="abb-collector-heading"
    >
      <header className="operation-abb-header">
        <div>
          <h2 id="abb-collector-heading">机器人实时接入</h2>
          <p className="operation-note">
            主机通过 RWS 1.0 统一只读采集，所有监控页面共享数据。RAPID 任务留空可暂停读取程序指针和源码。
          </p>
        </div>
        <div className="operation-abb-status-col">
          <span className="operation-state" data-ready={Boolean(collector?.connected)} role="status">
            {collector?.paused ? "I/O 调试已暂停采集" : collector?.connected
              ? `已连接 │ ${collector.latencyMs ?? 0} ms │ 采样 ${collector.sampleCount}`
              : collector?.enabled
                ? "自动重连中"
                : "已停止采集"}
          </span>
          <IoSwitch
            label="机器人实时采集"
            enabled={collector?.enabled ?? true}
            disabled={busy || !collector}
            onChange={(enabled) => void save(enabled)}
          />
        </div>
      </header>

      {abbLive && (
        <div className="operation-abb-livebar ef-field">
          <span>模式：{modeInfo.label} ({modeInfo.code})</span>
          <span>控制柜：{ctrlInfo.label}</span>
          <span>执行：{abbLive.running ? "运行中" : "已停止"}{abbLive.speedRatio !== undefined ? ` │ ${abbLive.speedRatio}%` : ""}</span>
          <span>信号：{abbLive.signals?.length ?? Object.keys(abbLive.io ?? {}).length} 路</span>
          <span>程序：{abbLive.program || "—"}{abbLive.line ? ` LN ${abbLive.line}` : ""}</span>
        </div>
      )}

      <form
        className="operation-abb-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save(true);
        }}
      >
        <div>
          <Label htmlFor="abb-rws-url">控制器地址（RWS URL）</Label>
          <Input id="abb-rws-url" value={url} onChange={(e) => setUrl(e.target.value)} disabled={busy} spellCheck={false} />
        </div>
        <div>
          <Label htmlFor="abb-rws-user">RWS 用户名</Label>
          <Input id="abb-rws-user" value={user} onChange={(e) => setUser(e.target.value)} disabled={busy} spellCheck={false} />
        </div>
        <div>
          <Label htmlFor="abb-rws-pass">RWS 密码</Label>
          <Input
            id="abb-rws-pass"
            type="password"
            placeholder={collector?.hasPassword ? "已保存，留空保持不变" : "默认 robotics"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
            autoComplete="new-password"
          />
        </div>
        <div>
          <Label htmlFor="abb-rws-unit">机械单元</Label>
          <Input id="abb-rws-unit" value={unit} onChange={(e) => setUnit(e.target.value)} disabled={busy} spellCheck={false} />
        </div>
        <div>
          <Label htmlFor="abb-rws-task">RAPID 任务</Label>
          <Input id="abb-rws-task" placeholder="留空关闭程序读取" value={task} onChange={(e) => setTask(e.target.value)} disabled={busy} spellCheck={false} />
        </div>
        <div>
          <Label htmlFor="abb-rws-tool">持板工具</Label>
          <Input id="abb-rws-tool" value={tool} onChange={(e) => setTool(e.target.value)} disabled={busy} spellCheck={false} />
        </div>
        <div>
          <Label htmlFor="abb-rws-interval">运行时位姿采样间隔（秒）</Label>
          <Input
            id="abb-rws-interval"
            type="number"
            min={0.4}
            max={2}
            step={0.05}
            value={interval}
            onChange={(e) => setIntervalSec(e.target.value)}
            disabled={busy}
          />
        </div>
        <div className="operation-abb-actions">
          <Button type="submit" tone="accent" disabled={busy}>{collector?.paused ? "保存配置" : "保存并采集"}</Button>
          <Button tone="soft" disabled={busy || collector?.paused} onClick={() => void testConnection()}>测试连接</Button>
        </div>
      </form>
      {feedback && <p className="operation-abb-feedback ef-field" role="status">{feedback}</p>}
      {collector?.enabled && collector.warning && <Notice>{collector.warning}</Notice>}
      {(problem || (collector?.enabled && !collector.connected && collector.error)) && (
        <Notice>{problem || collector?.error}</Notice>
      )}
      {collector && <RobotEventLog events={collector.events} />}
    </Panel>
  );
}

type WebPlcCredentialsStatus = { username: string; hasPassword: boolean; certificateSha256: string };

function WebPlcCredentialsForm({ host, busy, paused, test }: { host: string; busy: boolean; paused: boolean; test: () => void }) {
  const [saved, setSaved] = useState<WebPlcCredentialsStatus>();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const [feedback, setFeedback] = useState("");
  const endpoint = LINE_API + "/plc/web-credentials";

  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint + "?host=" + encodeURIComponent(host), { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error("无法读取 WebPLC 配置。");
        const status: WebPlcCredentialsStatus = await response.json();
        if (controller.signal.aborted) return;
        setSaved(status);
        setUsername(status.username);
        setFingerprint(status.certificateSha256);
      })
      .catch(() => { if (!controller.signal.aborted) setProblem("无法读取 WebPLC 配置。"); });
    return () => controller.abort();
  }, [host, endpoint]);

  const dirty = username.trim() !== saved?.username || fingerprint !== saved?.certificateSha256 || Boolean(password);
  const needsPassword = !saved?.hasPassword || username.trim() !== saved.username;
  const disabled = busy || saving || !host || !saved;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (disabled || !dirty) return;
    setSaving(true);
    setProblem("");
    setFeedback("");
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host, username, password: password || undefined, certificateSha256: fingerprint }),
      });
      const reply = await response.json();
      if (!response.ok) throw new Error(typeof reply.detail === "string" ? reply.detail : "无法保存 WebPLC 配置。");
      setSaved(reply);
      setUsername(reply.username);
      setFingerprint(reply.certificateSha256);
      setPassword("");
      setFeedback("WebPLC 凭据已保存。");
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "无法保存 WebPLC 配置。");
    } finally {
      setSaving(false);
    }
  }

  return <details className="operation-webplc">
    <summary>WebPLC 凭据 <span>{saved?.hasPassword ? "已保存" : "未配置"}</span></summary>
    <form className="operation-abb-form" onSubmit={save}>
      <div>
        <Label htmlFor="plc-web-user">WebPLC 账号</Label>
        <Input id="plc-web-user" required maxLength={128} value={username} disabled={disabled}
          onChange={event => setUsername(event.target.value)} autoComplete="username" />
      </div>
      <div>
        <Label htmlFor="plc-web-password">WebPLC 密码</Label>
        <Input id="plc-web-password" type="password" autoComplete="new-password" required={needsPassword}
          maxLength={512} placeholder={saved?.hasPassword ? "留空保留已保存的密码" : undefined}
          disabled={disabled} value={password} onChange={event => setPassword(event.target.value)} />
      </div>
      <div className="operation-webplc-fingerprint">
        <Label htmlFor="plc-web-fingerprint">HTTPS 证书 SHA-256 指纹</Label>
        <Input id="plc-web-fingerprint" maxLength={95} value={fingerprint} disabled={disabled}
          onChange={event => setFingerprint(event.target.value)} spellCheck={false} autoComplete="off" />
        <small>使用设备自带证书时，填入通过现场可信渠道核对的指纹。</small>
      </div>
      <div className="operation-abb-actions">
        <Button type="submit" tone="accent" disabled={disabled || !dirty}>保存凭据</Button>
        <Button type="button" tone="soft" disabled={disabled || paused || dirty || !saved?.hasPassword} onClick={test}>测试 WebPLC</Button>
      </div>
    </form>
    {feedback && <p className="operation-abb-feedback ef-field" role="status">{feedback}</p>}
    {problem && <Notice>{problem}</Notice>}
  </details>;
}

function PlcCollectorPanel({ feed }: { feed: TelemetryFeed }) {
  const plcIO = useSyncExternalStore(feed.subscribe, feed.getPlcIO);
  const plcRegisters = useSyncExternalStore(feed.subscribe, feed.getPlcRegisters);
  const [collector, setCollector] = useState<PlcCollectorStatus | null>(null);
  const [accessMode, setAccessMode] = useState<PlcAccessMode>("read-only");
  const [host, setHost] = useState("192.168.2.1");
  const [port, setPort] = useState("102");
  const [localTsap, setLocalTsap] = useState("0100");
  const [remoteTsap, setRemoteTsap] = useState("0200");
  const [interval, setIntervalSec] = useState("0.25");
  const [webInterval, setWebInterval] = useState("0.5");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [problem, setProblem] = useState("");
  const initialized = useRef(false);

  useEffect(() => {
    let alive = true;
    async function pollStatus() {
      try {
        const res = await fetch(LINE_API + "/plc/collector", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as PlcCollectorStatus;
        if (!alive) return;
        setCollector(data);
        if (!initialized.current) {
          initialized.current = true;
          setAccessMode(data.accessMode);
          setHost(data.host);
          setPort(String(data.port));
          setLocalTsap(data.localTsap);
          setRemoteTsap(data.remoteTsap);
          setIntervalSec(String(data.interval));
          setWebInterval(String(data.webInterval));
        }
      } catch {
        // Keep current state when offline.
      }
    }
    void pollStatus();
    const timer = window.setInterval(() => void pollStatus(), 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const usesWebPlc = accessMode === "read-write";

  function connectionSettings() {
    return {
      host: host.trim(), accessMode,
      port: Number(port) || 102,
      localTsap: localTsap.trim().toUpperCase(),
      remoteTsap: remoteTsap.trim().toUpperCase(),
      interval: Number(interval) || 0.25,
      webInterval: Number(webInterval) || 0.5,
    };
  }

  async function save(enabledOverride?: boolean) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    setFeedback("");
    try {
      const payload = {
        ...connectionSettings(),
        enabled: enabledOverride ?? (collector?.enabled ?? true),
      };
      const res = await fetch(LINE_API + "/plc/collector", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(typeof err?.detail === "string" ? err.detail : "保存 PLC 采集配置失败。");
      }
      const saved = (await res.json()) as PlcCollectorStatus;
      setCollector(saved);
      const protocol = saved.accessMode === "read-write" ? "PLC 读写" : "S7comm";
      setFeedback(saved.enabled ? `已保存 ${protocol} 采集配置。` : "Siemens PLC 实时采集已停止。");
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "保存 PLC 采集配置失败。");
    } finally {
      setBusy(false);
    }
  }

  async function testConnection(web = usesWebPlc) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    setFeedback("");
    try {
      const res = await fetch(LINE_API + "/plc/collector/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...connectionSettings(), accessMode: web ? "read-write" : "read-only" }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(typeof err?.detail === "string" ? err.detail : "连接 Siemens PLC 失败。");
      }
      const result = (await res.json()) as PlcCollectorSummary & { latencyMs: number };
      const modeLabel = result.mode === "auto" ? "自动模式" : result.mode === "manual" ? "手动模式" : "待机";
      const transport = result.readTransport === "web" ? "WebPLC 读取" : `S7comm 读取 · PDU ${result.pduSize}`;
      const connection = web ? `${transport} · WebPLC 写权限${result.webWriteAllowed ? "已授权" : "未授权"}` : transport;
      setFeedback(
        `连接成功（${result.latencyMs} ms │ ${connection}）│ ${modeLabel} │ ${result.running ? "运行中" : "已停止"} │ ` +
        `${result.pointCount} 路位点 · ${result.registerCount} 个寄存器（高电平 I:${result.activeCounts.I} Q:${result.activeCounts.Q} M:${result.activeCounts.M} V:${result.activeCounts.V}）`,
      );
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "连接 Siemens PLC 失败。");
    } finally {
      setBusy(false);
    }
  }

  const summary = collector?.summary;
  const modeLabel = summary?.mode === "auto" ? "自动模式" : summary?.mode === "manual" ? "手动模式" : "待机";
  const highCount = plcIO ? Object.values(plcIO).filter(Boolean).length : 0;

  return (
    <Panel
      className="operation-panel operation-abb"
      data-connected={collector?.connected || undefined}
      aria-labelledby="plc-collector-heading"
    >
      <header className="operation-abb-header">
        <div>
          <h2 id="plc-collector-heading">PLC 实时接入</h2>
          <p className="operation-note">
            实时读取优先走 S7comm。读写模式通过 WebPLC 发送质检结果和设置参数，S7comm 无法接入时也可用 WebPLC 读取。
          </p>
        </div>
        <div className="operation-abb-status-col">
          <span className="operation-state" data-ready={Boolean(collector?.connected)} role="status">
            {collector?.paused ? "I/O 调试已暂停采集" : collector?.connected
              ? `已连接 │ ${collector.latencyMs ?? 0} ms │ 采样 ${collector.sampleCount}`
              : collector?.enabled
                ? "自动重连中"
                : "已停止采集"}
          </span>
          <IoSwitch
            label="PLC 实时采集"
            enabled={collector?.enabled ?? true}
            disabled={busy || !collector}
            onChange={(enabled) => void save(enabled)}
          />
        </div>
      </header>

      {collector?.connected && summary && (
        <div className="operation-abb-livebar ef-field">
          <span>PLC 工况：{modeLabel}</span>
          <span>读取协议：{summary.readTransport === "web" ? "WebPLC" : "S7comm"}</span>
          {collector.accessMode === "read-write" && <span>WebPLC 写权限：{summary.webWriteAllowed ? "已授权" : "未授权"}</span>}
          <span>运行：{summary.running ? "运行中" : "已停止"}</span>
          <span>有效高电平：{highCount} / {summary.pointCount}</span>
          <span>I:{summary.activeCounts.I} Q:{summary.activeCounts.Q} M:{summary.activeCounts.M} V:{summary.activeCounts.V}</span>
          <span>龙门回零：Y{summary.yHomed ? "1" : "0"} / Z{summary.zHomed ? "1" : "0"}</span>
          {gantryAxes.map(axis => {
            const { positionMm, speedMmS } = gantryReading(axis, plcRegisters);
            return <span key={axis}>
              {axis.toUpperCase()} 轴 {positionMm === undefined ? "—" : `${formatPlcNumber.format(positionMm)} mm`}
              {" / "}{speedMmS === undefined ? "—" : `${formatPlcNumber.format(speedMmS)} mm/s`}
            </span>;
          })}
        </div>
      )}
      {collector?.connected && summary?.webWriteError && <p className="operation-note">{summary.webWriteError}</p>}

      <form
        className="operation-abb-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save(true);
        }}
      >
        <div>
          <Label htmlFor="plc-access-mode">模式</Label>
          <Select value={accessMode} onValueChange={(value: PlcAccessMode) => setAccessMode(value)} disabled={busy}>
            <SelectTrigger id="plc-access-mode" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="read-only">只读</SelectItem>
              <SelectItem value="read-write">读写</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label htmlFor="plc-s7-host">PLC 地址（IP）</Label>
          <Input id="plc-s7-host" value={host} onChange={(e) => setHost(e.target.value)} disabled={busy} spellCheck={false} />
        </div>
        <>
          <div>
            <Label htmlFor="plc-s7-port">S7 端口</Label>
            <Input id="plc-s7-port" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} disabled={busy} />
          </div>
          <div>
            <Label htmlFor="plc-s7-local-tsap">本地 TSAP</Label>
            <Input id="plc-s7-local-tsap" value={localTsap} onChange={(e) => setLocalTsap(e.target.value)} disabled={busy} spellCheck={false} />
          </div>
          <div>
            <Label htmlFor="plc-s7-remote-tsap">远端 TSAP</Label>
            <Input id="plc-s7-remote-tsap" value={remoteTsap} onChange={(e) => setRemoteTsap(e.target.value)} disabled={busy} spellCheck={false} />
          </div>
        </>
        <div>
          <Label htmlFor="plc-interval">S7 采样间隔（秒）</Label>
          <Input
            id="plc-interval"
            type="number"
            min={0.05}
            max={5}
            step={0.05}
            value={interval}
            onChange={(e) => setIntervalSec(e.target.value)}
            disabled={busy}
          />
        </div>
        {usesWebPlc && <div>
          <Label htmlFor="plc-web-interval">WebPLC 备用读取间隔（秒）</Label>
          <Input id="plc-web-interval" type="number" min={0.5} max={2} step={0.05}
            value={webInterval} onChange={(e) => setWebInterval(e.target.value)} disabled={busy} />
        </div>}
        <div className="operation-abb-actions">
          <Button type="submit" tone="accent" disabled={busy}>{collector?.paused ? "保存配置" : "保存并采集"}</Button>
          <Button tone="soft" disabled={busy || collector?.paused} onClick={() => void testConnection()}>测试连接</Button>
        </div>
      </form>
      <WebPlcCredentialsForm key={host.trim()} host={host.trim()} busy={busy} paused={Boolean(collector?.paused)}
        test={() => void testConnection(true)} />
      {feedback && <p className="operation-abb-feedback ef-field" role="status">{feedback}</p>}
      {(problem || (collector?.enabled && !collector.connected && collector.error)) && (
        <Notice>{problem || collector?.error}</Notice>
      )}
    </Panel>
  );
}

export function OperationWorkbench({
  feed,
  onBlueprint,
  focusIo,
}: {
  feed: TelemetryFeed;
  onBlueprint(): void;
  focusIo: boolean;
}) {
  const status = useSyncExternalStore(feed.subscribe, feed.getWorkcell);
  const connection = useSyncExternalStore(feed.subscribe, feed.getConnection);
  const [applying, setApplying] = useState(false);
  const [planDraft, setPlanDraft] = useState<Operation[] | null>(null);
  const [writing, setWriting] = useState(false);
  const [planProblem, setPlanProblem] = useState("");
  const [ioProblem, setIoProblem] = useState<{
    area: "debug" | "conveyor" | "points";
    message: string;
  } | null>(null);
  const [address, setAddress] = useState("");
  const [action, setAction] = useState("");
  const planPending = useRef(false);
  const ioPending = useRef(false);
  const ioHeading = useRef<HTMLHeadingElement>(null);
  const online = connection === "online" && status !== null;
  const debugEnabled = status?.ioDebugEnabled ?? false;
  const directions = status?.conveyorDirections ?? defaultDirections;
  const points = status?.liveIoPoints ?? noPoints;
  const plan = planDraft ?? (status?.plan.length ? status.plan : REAL_WORK_PLAN);
  const usedActions = new Set(points.map((point) => point.action));
  const unlinked = STEPS.find((step) => step.id === status?.unlinkedStage);

  useEffect(() => {
    if (focusIo) ioHeading.current?.focus();
  }, [focusIo]);

  async function applyPlan() {
    if (planPending.current || !online) return;
    if (plan.some(entry => !PLC_PLAN_INPUT.test(entry.input) || !WORK_PLAN_OUTPUT.test(entry.output))) {
      setPlanProblem("请填写有效的现场工序输入和输出地址。");
      return;
    }
    planPending.current = true;
    setApplying(true);
    setPlanProblem("");
    try {
      const response = await fetch(LINE_API + "/operation-mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error();
    } catch {
      setPlanProblem("无法应用点位，请检查本机服务后重试。");
    } finally {
      planPending.current = false;
      setApplying(false);
    }
  }

  async function writeIo(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    body?: object,
  ) {
    if (ioPending.current || !online) return false;
    ioPending.current = true;
    setWriting(true);
    setIoProblem(null);
    try {
      await writeIoSetting(path, method, body);
      return true;
    } catch (cause) {
      setIoProblem({
        area: path === "/io-debug" ? "debug" : path === "/conveyor-directions" ? "conveyor" : "points",
        message: cause instanceof Error ? cause.message : "无法更新 I/O 设置。",
      });
      return false;
    } finally {
      ioPending.current = false;
      setWriting(false);
    }
  }

  async function addPoint(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pointAddress = address.trim().toUpperCase();
    if (
      !pointAddress ||
      (!PLC_PLAN_INPUT.test(pointAddress) && !PLC_OUTPUT.test(pointAddress) && !isRobotIoAddress(pointAddress))
    ) {
      setIoProblem({
        area: "points",
        message: "请输入 PLC 或机器人位地址，如 Q8.6、M10.4 或 DO10_3。",
      });
      return;
    }
    if (!action || usedActions.has(action)) {
      setIoProblem({ area: "points", message: "请选择一个可用的全景动作。" });
      return;
    }
    if (
      await writeIo("/io-points", "POST", { address: pointAddress, action })
    ) {
      setAddress("");
      setAction("");
    }
  }

  async function applyRealIoPresets() {
    if (ioPending.current || !online) return;
    ioPending.current = true;
    setWriting(true);
    setIoProblem(null);
    try {
      for (const existing of points) {
        await writeIoSetting("/io-points/" + existing.address, "DELETE");
      }
      for (const preset of REAL_IO_POINT_PRESETS) {
        await writeIoSetting("/io-points", "POST", {
          address: preset.address,
          action: preset.action,
        });
      }
    } catch (cause) {
      setIoProblem({
        area: "points",
        message: cause instanceof Error ? cause.message : "载入点表预设失败。",
      });
    } finally {
      ioPending.current = false;
      setWriting(false);
    }
  }

  return (
    <LabPage tool="operation" className="operation-workbench">
      <Panel
        className="operation-panel operation-debug"
        data-enabled={debugEnabled}
        aria-labelledby="io-debug-heading"
      >
        <header className="operation-debug-header">
          <div className="operation-io-title">
            <h2 id="io-debug-heading" ref={ioHeading} tabIndex={-1}>
              仿真 I/O 调试
            </h2>
            <p id="io-debug-description" className="operation-note">
              {debugEnabled
                ? "PLC 与机器人实时采集已暂停，可在全景监控切换模拟信号。"
                : "开启后会暂停 PLC 与机器人实时采集，并在全景监控启用模拟信号。"}
            </p>
          </div>
          {debugEnabled && (
            <a
              className="operation-monitor-link"
              href="#monitor?panel=io-debug"
            >
              打开全景监控
            </a>
          )}
          <IoSwitch
            label="IO调试"
            description="io-debug-description"
            enabled={debugEnabled}
            disabled={!online || writing}
            onChange={(enabled) =>
              void writeIo("/io-debug", "PUT", { enabled })
            }
          />
        </header>
        {ioProblem?.area === "debug" && <Notice>{ioProblem.message}</Notice>}
      </Panel>
      <AbbCollectorPanel feed={feed} />
      <PlcCollectorPanel feed={feed} />
      <QualityHandoff />
      <WorkcellIoPanel feed={feed} />
      <Panel className="operation-panel operation-debug" aria-labelledby="quality-announcement-heading">
        <header className="operation-debug-header">
          <div className="operation-io-title">
            <h2 id="quality-announcement-heading">质检播报</h2>
            <p className="operation-note">拍照后显示质检照片、播报结果，并写入产线助手当前对话。DeepSeek 使用「语音回复」中的配置。</p>
          </div>
        </header>
      </Panel>
      <Panel
        className="operation-panel operation-conveyor"
        aria-labelledby="conveyor-direction-heading"
      >
        <header className="operation-conveyor-header">
          <h2 id="conveyor-direction-heading">传送带方向</h2>
          <p className="operation-note">
            设置真实作业在三维监控中的输送方向。现场电机由 PLC 控制。
            {debugEnabled && "当前开启 I/O 调试，请在作业蓝图中调整仿真方向。"}
          </p>
        </header>
        <div className="operation-conveyor-grid">
          {conveyorRows.map((row) => {
            const current = directions[row.key];
            return (
              <div key={row.key} className="operation-conveyor-row">
                <div className="operation-conveyor-meta">
                  <span className="operation-conveyor-name">{row.label}</span>
                  <span className="operation-note">
                    {current === "forward" ? row.forwardHint : row.reverseHint}
                  </span>
                </div>
                <div
                  className="operation-direction-group"
                  role="group"
                  aria-label={row.label + "方向"}
                >
                  {directionChoices.map((choice) => {
                    const selected = current === choice.value;
                    return (
                      <Button
                        key={choice.value}
                        tone={selected ? "accent" : "soft"}
                        aria-pressed={selected}
                        disabled={!online || writing || selected}
                        onClick={() =>
                          void writeIo("/conveyor-directions", "PUT", {
                            [row.key]: choice.value,
                          })
                        }
                      >
                        {choice.label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
        {ioProblem?.area === "conveyor" && <Notice>{ioProblem.message}</Notice>}
      </Panel>
      <div className="operation-body">
        <Panel
          className="operation-panel operation-points"
          aria-labelledby="io-debug-points-heading"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
            <h2 id="io-debug-points-heading">现场 I/O 点位</h2>
            <Button
              tone="soft"
              icon={<Database size={15} />}
              disabled={!online || writing}
              onClick={() => void applyRealIoPresets()}
            >
              载入点表预设
            </Button>
          </div>
          <form
            className="operation-io-form"
            onSubmit={(event) => void addPoint(event)}
          >
            <div>
              <Label htmlFor="io-debug-address">IO 地址</Label>
              <Input
                id="io-debug-address"
                placeholder="例如 Q8.6 或 DO10_3"
                value={address}
                maxLength={10}
                spellCheck={false}
                autoComplete="off"
                required
                disabled={!online || writing}
                onChange={(event) => setAddress(event.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="io-debug-action">全景动作</Label>
              <Select
                value={action}
                onValueChange={setAction}
                disabled={!online || writing}
              >
                <SelectTrigger
                  id="io-debug-action"
                  className="operation-action-select"
                >
                  <SelectValue placeholder="选择全景动作" />
                </SelectTrigger>
                <SelectContent>
                  {IO_ACTIONS.filter(item => item.id !== "workcell-start").map((item) => (
                    <SelectItem
                      key={item.id}
                      value={item.id}
                      disabled={usedActions.has(item.id)}
                    >
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="submit"
              tone="accent"
              disabled={
                !online || writing || IO_ACTIONS.every(item => item.id === "workcell-start" || usedActions.has(item.id))
              }
              icon={<Plus size={16} />}
            >
              添加 IO 点
            </Button>
          </form>
          {ioProblem?.area === "points" && <Notice>{ioProblem.message}</Notice>}
          {points.length ? (
            <table className="operation-bindings">
              <caption className="sr-only">已绑定的 I/O 点位</caption>
              <thead>
                <tr>
                  <th scope="col">地址</th>
                  <th scope="col">全景动作</th>
                  <th scope="col">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {points.map((point) => (
                  <tr key={point.address}>
                    <th scope="row">
                      <code>{point.address}</code>
                    </th>
                    <td>{ioActionLabels.get(point.action)}</td>
                    <td>
                      <Button
                        tone="plain"
                        disabled={!online || writing}
                        aria-label={"移除 " + point.address}
                        title={"移除 " + point.address}
                        icon={<Trash2 size={16} />}
                        onClick={() =>
                          void writeIo("/io-points/" + point.address, "DELETE")
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="operation-empty">暂无调试点位</p>
          )}
        </Panel>
        <Panel
          className="operation-panel"
          aria-labelledby="operation-devices-heading"
        >
          <h2 id="operation-devices-heading">现场接入</h2>
          {!debugEnabled && (
            <p
              className="operation-state"
              data-ready={status?.liveReady ?? false}
              role="status"
            >
              {liveOperationLabel(status)}
            </p>
          )}
          <dl className="operation-devices" aria-label="现场数据接入状态">
            <div>
              <dt>PLC I/O</dt>
              <dd data-state={status?.plc}>
                {status ? deviceLabels[status.plc] : "—"}
              </dd>
            </div>
            <div>
              <dt>机器人</dt>
              <dd data-state={status?.abb}>
                {status ? deviceLabels[status.abb] : "—"}
              </dd>
            </div>
          </dl>
          <section
            className="operation-mapping"
            aria-labelledby="operation-points-heading"
          >
            <h3 id="operation-points-heading">现场工序 I/O 点位绑定</h3>
            <p className="operation-note">
              {status?.planValid
                ? `已保存 ${status.pointCount} 个现场点位。`
                : status?.plan.length ? "核对已绑定的工序点位。" : "当前使用标准工序点位，可按现场接线调整。"}
            </p>
            {STEPS.map(step => {
              const entry = plan.find(item => item.stage === step.id) ?? { stage: step.id, input: "", output: "" };
              return <div className="operation-io-form" key={step.id}>
                <span>{step.label}</span>
                {(["input", "output"] as const).map(field => (
                  <Input key={field} aria-label={step.label + (field === "input" ? "输入" : "输出")}
                    value={entry[field]} maxLength={10} disabled={applying}
                    onChange={event => {
                      const value = event.target.value.toUpperCase().trim();
                      setPlanDraft([...plan.filter(item => item.stage !== step.id), { ...entry, [field]: value }]);
                    }} />
                ))}
              </div>;
            })}
            {!!status?.missingPoints.length && (
              <p className="operation-note">
                未上报点位 <code>{status.missingPoints.join("、")}</code>
              </p>
            )}
            {unlinked && (
              <p className="operation-note">
                当前工序「{unlinked.label}」未绑定点位。
              </p>
            )}
            <div className="operation-actions">
              <Button onClick={onBlueprint}>打开作业蓝图</Button>
              <Button
                disabled={applying || !online}
                onClick={() => void applyPlan()}
              >
                {applying ? "正在应用…" : "应用现场工序点位"}
              </Button>
            </div>
            {planProblem && <Notice>{planProblem}</Notice>}
          </section>
        </Panel>
      </div>
    </LabPage>
  );
}
