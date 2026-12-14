import { localHost } from "./assistantLan";
import { memo, useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import project from "../../shared/hmi-project.json";
import speedSettings from "../../shared/hmi-speed-settings.json";
import { PLC_MEMORY_MAP } from "../blueprint/plcMemoryMap";
import { LINE_API, type Frame, type PlcCollectorStatus, type PlcBits, type PlcReadings, type PlcRegisters,
  type WorkcellStatus } from "../sim/types";
import { Button, Notice } from "./common";
import { HmiOriginalScreen, type HmiNumberField } from "./HmiOriginalScreen";
import { missingReading, useHmiReadout, withoutNegativeZero } from "./hmiReadings";
import "./hmi-monitor.css";

const names = new Map(PLC_MEMORY_MAP.map(({ address, name }) => [address, name]));
const tags = new Map(project.tags.map(tag => [tag.address, tag.kind]));
const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4, useGrouping: false });

function RegisterValue({ text, live }: { text: string; live: boolean }) {
  const { display, held } = useHmiReadout(text, live);
  return <span className="hmi-value" data-last-reading={held || undefined}>{display}</span>;
}

const Signal = memo(function Signal({ address, bit, text, live }: {
  address: string; bit?: boolean; text?: string; live?: boolean;
}) {
  return <div>
    <dt><span>{names.get(address) ?? "工程寄存器"}</span><code>{address}</code></dt>
    <dd>{text === undefined ? <span className="hmi-value hmi-bit" data-state={bit == null ? "unknown" : bit ? "on" : "off"}>
      {bit == null ? missingReading : bit ? "ON" : "OFF"}</span>
      : <RegisterValue text={text} live={Boolean(live)} />}</dd>
  </div>;
});

function Signals({ addresses, readings, live }: { addresses: readonly string[]; readings: PlcReadings; live: boolean }) {
  return <dl className="hmi-signals">
    {addresses.map(address => {
      if (tags.get(address) === "bit") {
        const bit = readings.io?.[address];
        return <Signal key={address} address={address} bit={bit == null ? undefined : Boolean(bit)} />;
      }
      const value = readings.registers?.[address];
      const text = value == null ? missingReading : withoutNegativeZero(number.format(value));
      return <Signal key={address} address={address} text={text} live={live} />;
    })}
  </dl>;
}

const liveSpeedSettings = new Set(speedSettings);
type NumberEdit = { address: string; value: string; expected?: number };

export function HmiMonitor({ io, registers, lastReadings, workcell, frame }: PlcReadings & {
  lastReadings: PlcReadings | null; workcell: WorkcellStatus | null; frame: Frame | null;
}) {
  const [screen, setScreen] = useState({ current: 1, previous: 1 });
  const [expanded, setExpanded] = useState(false);
  const [showPoints, setShowPoints] = useState(false);
  const [edit, setEdit] = useState<NumberEdit>();
  const focusedField = useRef<{ address: string; expected?: number }>(undefined);
  const [simulatedInputs, setSimulatedInputs] = useState<PlcRegisters>({});
  const [simulatedSwitches, setSimulatedSwitches] = useState<PlcBits>({});
  const [writing, setWriting] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean }>();
  const [collector, setCollector] = useState<PlcCollectorStatus | null>(null);
  const [search, setSearch] = useState("");
  const conditionId = useId();
  const simulated = Boolean(workcell?.ioDebugEnabled);
  const live = !simulated && workcell?.plc === "online" && io != null;
  const retained = !simulated && !live && Boolean(lastReadings?.io || lastReadings?.registers);
  const simulatedPoints = workcell?.ioPoints?.map(point => [point.address, point.active] as const) ?? [];
  const simulatedFrame = frame?.source === "simulation" ? frame.plc : undefined;
  const readings: PlcReadings = simulated
    ? { io: { ...simulatedFrame?.io, ...Object.fromEntries(simulatedPoints), ...simulatedSwitches },
      registers: simulatedInputs }
    : live ? { io, registers } : lastReadings ?? { io: null, registers: null };

  useEffect(() => {
    focusedField.current = undefined;
    setEdit(undefined);
    setResult(undefined);
    if (!simulated) {
      setSimulatedInputs({});
      setSimulatedSwitches({});
    }
  }, [simulated]);

  useEffect(() => {
    if (live || simulated) return;
    focusedField.current = undefined;
    setEdit(undefined);
  }, [live, simulated]);

  useEffect(() => {
    if (!live || !localHost()) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      try {
        const response = await fetch(LINE_API + "/plc/collector", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]),
        });
        if (!response.ok) throw new Error("PLC 状态不可用");
        const status: PlcCollectorStatus = await response.json();
        if (!controller.signal.aborted) setCollector(status);
      } catch {
        if (!controller.signal.aborted) setCollector(null);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 1500);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      setCollector(null);
    };
  }, [live]);

  const summary = collector?.summary;
  const canWrite = live && collector?.connected && collector.accessMode === "read-write" && summary?.webWriteAllowed;
  const blocked = !localHost() ? "局域网仅支持只读监控。" : !live || !collector?.connected ? "等待 PLC 实时采样。"
      : !canWrite ? "修改速度需要启用 WebPLC 读写，且账号有写权限。"
        : summary?.mode !== "manual" || summary.running || summary.yAxisSpeed !== 0 || summary.zAxisSpeed !== 0
          ? "设备须处于手动模式，作业和 Y/Z 轴均须停止。" : undefined;
  const current = edit && (simulated ? simulatedInputs : live ? registers : null)?.[edit.address];
  const stale = edit != null && edit.expected !== current;
  const value = edit?.value.trim() ? Number(edit.value) : NaN;
  const valueKind = edit && tags.get(edit.address);
  const valid = Number.isFinite(value) && (simulated
    ? valueKind === "real" ? Number.isFinite(Math.fround(value))
      : Number.isInteger(value) && value >= 0 && value <= (valueKind === "byte" ? 255 : 65535)
    : edit?.expected != null && value > 0 && value <= edit.expected);
  const changed = edit != null && value !== edit.expected;
  const matching = project.tags.filter(({ address }) =>
    (address + " " + (names.get(address) ?? "")).toLowerCase().includes(search.trim().toLowerCase()));

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!edit || writing || stale || !valid || !changed) return;
    if (simulated) {
      const updated = valueKind === "real" ? Math.fround(value) : value;
      setSimulatedInputs(previous => ({ ...previous, [edit.address]: updated }));
      setResult({ text: `${edit.address} 仿真值 ${number.format(updated)}` });
      setEdit(undefined);
      return;
    }
    if (blocked || !liveSpeedSettings.has(edit.address)) return;
    setWriting(true);
    setResult(undefined);
    try {
      const response = await fetch(LINE_API + "/plc/hmi/speed", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: edit.address, value, expected: edit.expected }),
      });
      const reply = await response.json();
      if (!response.ok) throw new Error(typeof reply.detail === "string" ? reply.detail : "PLC 没有确认写入。");
      setEdit(undefined);
      setResult({ text: `${edit.address} 回读 ${number.format(reply.value)} mm/s` });
    } catch (error) {
      setResult({ text: error instanceof Error ? error.message : "PLC 没有确认写入。", error: true });
    } finally {
      setWriting(false);
    }
  }

  const renderNumberField = useCallback(({ address, outputOnly, text, observed, style }: HmiNumberField) => {
    const active = (live || simulated) && edit != null && edit.address === address;
    const unavailable = !address ? "原工程未绑定变量"
      : outputOnly ? "原工程输出域，数值随采集更新"
        : simulated ? undefined
          : !liveSpeedSettings.has(address) ? "现场写入范围尚未核对"
            : blocked ?? (observed == null || observed <= 0 ? "当前速度无有效正值" : undefined);
    const canEdit = !unavailable && !writing;
    const label = address ? names.get(address) ?? address : "未绑定数值";
    const title = [label, address !== label && address, unavailable].filter(Boolean).join(" · ");
    const inputStyle = { font: "inherit", fontSize: style.fontSize, textAlign: style.textAlign };

    const acceptsInput = !outputOnly && address && (simulated || liveSpeedSettings.has(address));
    if (!acceptsInput) return <input className="hmi-native-number" type="text" readOnly
      aria-label={label} tabIndex={-1} value={text} title={title} style={inputStyle} />;

    return <input
      className="hmi-native-number"
      type="number" step="any" inputMode="decimal"
      aria-label={label} aria-describedby={conditionId}
      aria-invalid={active && changed && !valid || undefined}
      title={title}
      readOnly={!canEdit}
      tabIndex={!canEdit && !active ? -1 : undefined}
      value={active ? edit.value : text === missingReading ? "" : text}
      placeholder={missingReading}
      style={inputStyle}
      onFocus={event => {
        if (!canEdit || !address || active) return;
        focusedField.current = { address, expected: observed };
        event.currentTarget.select();
      }}
      onChange={event => {
        if (!canEdit || !address) return;
        const focus = focusedField.current;
        focusedField.current = undefined;
        const expected = active ? edit.expected : focus?.address === address ? focus.expected : observed;
        setEdit({ address, value: event.target.value, expected });
        setResult(undefined);
      }}
      onKeyDown={event => {
        if (event.key === "Enter" && canEdit) {
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }
        if (event.key === "Escape" && active && !writing) {
          event.stopPropagation();
          setEdit(undefined);
        }
      }}
    />;
  }, [blocked, changed, conditionId, edit, live, simulated, valid, writing]);

  const changeScreen = useCallback((page: number) => {
    if (writing || page === screen.current) return;
    setEdit(undefined);
    setResult(undefined);
    setScreen({ current: page, previous: screen.current });
  }, [screen.current, writing]);
  const returnPage = useCallback(() => changeScreen(screen.previous), [changeScreen, screen.previous]);
  const simulateBit = useCallback((address: string, next: boolean) => {
    setSimulatedSwitches(previous => previous[address] === next ? previous : { ...previous, [address]: next });
  }, []);

  const writableScreen = screen.current === 2 || screen.current === 5 || screen.current === 6;
  const writeMessage = stale ? "采集值已变化，请取消后重新输入。"
    : edit && changed && !valid ? simulated ? "请输入与工程变量类型匹配的数值。"
      : `速度须大于 0 且不高于 ${edit.expected == null ? "当前值" : number.format(edit.expected)} mm/s。`
      : simulated ? "操作只更新网页 HMI 的仿真值。"
        : blocked ?? "速度有有效正值时，可在原位输入较低的设定值。";

  const status = <div className="hmi-statusbar" aria-label="HMI 采集状态">
    <span className="hmi-source" data-state={simulated ? "simulation" : live ? "online" : "offline"}>
      {simulated ? "仿真 I/O" : live ? "PLC 在线" : retained ? "PLC 已断线" : "PLC 未连接"}
    </span>
    {retained && <span className="hmi-chip">显示上次读数</span>}
    {live && <>
      <span className="hmi-chip">{canWrite ? "WebPLC 读写" : "只读监视"}</span>
      {summary && <span className="hmi-chip">{summary.mode === "manual" ? "手动" : summary.mode === "auto" ? "自动" : "模式未知"}
        {summary.running ? " · 运行中" : " · 已停止"}</span>}
    </>}
  </div>;
  const canvas = <form className="hmi-screen-form" onSubmit={save}>
    <HmiOriginalScreen number={screen.current} readings={readings} changePage={changeScreen}
      returnPage={returnPage} expanded={expanded} live={live} renderNumberField={renderNumberField}
      simulateBit={simulated ? simulateBit : undefined} />
    {(writableScreen || simulated && screen.current === 3) && <div className="hmi-write-bar">
      <p id={conditionId}>{writeMessage}
        {!simulated && (screen.current === 2 || screen.current === 6) && " 动作按钮由现场触摸屏操作。"}
      </p>
      {edit && <div className="hmi-tools">
        <Button type="button" tone="soft" disabled={writing} onClick={() => setEdit(undefined)}>取消</Button>
        <Button type="submit" tone="accent" disabled={!simulated && Boolean(blocked) || stale || !valid || !changed || writing}>
          {writing ? "正在回读…" : simulated ? "应用仿真值" : "写入 PLC"}
        </Button>
      </div>}
    </div>}
    {result && (result.error ? <Notice>{result.text}</Notice> : <p className="hmi-write-result" role="status">{result.text}</p>)}
  </form>;

  return <section className="hmi-monitor" aria-label="涂胶产线网页 HMI">
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <header className="hmi-heading">
        {status}
        <div className="hmi-tools">
          <Button tone="soft" aria-expanded={showPoints} onClick={() => setShowPoints(value => !value)}>I/O 点表</Button>
          <DialogTrigger asChild><Button tone="soft">放大画面</Button></DialogTrigger>
        </div>
      </header>
      {!expanded && canvas}
      <DialogContent className="hmi-expanded" aria-describedby={undefined}>
        <div className="hmi-expanded-heading"><DialogTitle>涂胶产线 HMI</DialogTitle>{status}</div>
        {expanded && canvas}
      </DialogContent>
    </Dialog>
    {showPoints && <section className="hmi-points" aria-label="HMI I/O 点表">
      <div className="hmi-filter">
        <Input type="search" aria-label="搜索 HMI 点位" placeholder="点位地址或名称" value={search} onChange={event => setSearch(event.target.value)} />
        <span>{matching.length} / {project.tags.length}</span>
      </div>
      {matching.length ? <Signals addresses={matching.map(tag => tag.address)} readings={readings} live={live} /> : <p>没有匹配的点位。</p>}
    </section>}
  </section>;
}
