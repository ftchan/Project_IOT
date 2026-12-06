import { useRef, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { writeIoSetting } from "../sim/ioDebug";
import { PLC_START_SIGNAL, type IoPointStatus, type RobotWorkState } from "../sim/types";
import { robotStateLabel, workcellPointByAddress } from "../sim/workcellIo";
import { formatPlcNumber, GANTRY_PLC } from "../sim/gantryFeedback";
import { Button, Notice } from "./common";

const robotStates: RobotWorkState[] = [0, 1, 2, 3, 4, 5, 6, 7];
const units = new Map([
  [GANTRY_PLC.y.position, "mm"], [GANTRY_PLC.z.position, "mm"],
  [GANTRY_PLC.y.speed, "mm/s"], [GANTRY_PLC.z.speed, "mm/s"],
]);

function NumericOverride({ address, value, disabled, onChange }: {
  address: string; value: number | string; disabled: boolean; onChange(value: number): void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = Number(new FormData(event.currentTarget).get("value"));
    if (Number.isFinite(value)) onChange(value);
  }
  return <form className="flex items-center gap-1" onSubmit={submit}>
    <Input className="w-20" name="value" aria-label={address + " 模拟值"} type="number"
      step="any" defaultValue={value} required disabled={disabled} />
    <Button type="submit" tone="soft" disabled={disabled}>设置</Button>
  </form>;
}

function SimulationIoPoint({ point, observed, disabled }: {
  point: IoPointStatus; observed?: boolean | number; disabled?: boolean;
}) {
  const [writing, setWriting] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef(false);
  const { address, override } = point;
  const group = address === PLC_START_SIGNAL;
  const unit = units.get(address);
  const label = group ? "机器人作业状态" : workcellPointByAddress.get(address)?.label ?? address;
  const value = observed ?? override;
  const locked = Boolean(disabled || writing);

  async function write(value: boolean | number | null) {
    if (pending.current) return;
    pending.current = true;
    setWriting(true);
    setProblem("");
    try {
      await writeIoSetting(`/io-points/${address}/override`, "PUT", { value });
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "无法更新模拟点位。");
    } finally {
      pending.current = false;
      setWriting(false);
    }
  }

  return <li className="grid gap-1 border-b border-border py-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="grid gap-0.5">
        <strong className="text-sm">{label}</strong>
        <span className="text-xs text-muted-foreground">
          <code>{address}</code>
          {unit && typeof value === "number" && ` · ${formatPlcNumber.format(value)} ${unit}`}
          {group && typeof value === "number" && ` · ${value} ${robotStateLabel(value as RobotWorkState)}`}
          {!unit && !group && typeof observed === "boolean" && ` · 当前 ${Number(observed)}`}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {group ? <Select value={override == null ? "auto" : String(override)} disabled={locked}
          onValueChange={next => void write(next === "auto" ? null : Number(next))}>
          <SelectTrigger aria-label="模拟 go_shuchu"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">跟随蓝图</SelectItem>
            {robotStates.map(state => <SelectItem key={state} value={String(state)}>
              {state} {robotStateLabel(state)}
            </SelectItem>)}
          </SelectContent>
        </Select> : unit ? <NumericOverride key={override == null ? "auto" : String(override)}
          address={address} value={typeof override === "number" ? override : ""}
          disabled={locked} onChange={next => void write(next)} /> :
          <Select value={override == null ? "auto" : override ? "1" : "0"} disabled={locked}
            onValueChange={next => void write(next === "auto" ? null : next === "1")}>
            <SelectTrigger aria-label={address + " " + label}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">跟随蓝图</SelectItem>
              <SelectItem value="0">设为 0</SelectItem>
              <SelectItem value="1">设为 1</SelectItem>
            </SelectContent>
          </Select>}
        {unit && override != null && <Button tone="plain" disabled={locked} aria-label={address + " 恢复蓝图"}
          onClick={() => void write(null)}>恢复</Button>}
      </div>
    </div>
    {problem && <Notice>{problem}</Notice>}
  </li>;
}

export function SimulationIoPoints({ points, io, disabled }: {
  points: readonly IoPointStatus[]; io?: Readonly<Record<string, boolean | number>>; disabled?: boolean;
}) {
  return <ul className="m-0 list-none p-0" aria-label="模拟 I/O 点">
    {points.filter(point => point.address === PLC_START_SIGNAL || workcellPointByAddress.has(point.address))
      .map(point => <SimulationIoPoint key={point.address} point={point} observed={io?.[point.address]} disabled={disabled} />)}
  </ul>;
}
