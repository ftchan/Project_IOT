import robotPoints from "../../shared/robot-io-map.json";
import memoryPoints from "../../shared/plc-memory-map.json";
import { DEFAULT_WORK_PLAN } from "../scene/document";
import { PROCESS } from "../sim/types";
import { WORKCELL_BINDINGS, WORKCELL_POINTS, workcellPointByAddress } from "../sim/workcellIo";

export type PlcMemoryArea = "I" | "Q" | "M" | "V";
export type RobotIoArea = "DI" | "DO";
export type MemoryArea = PlcMemoryArea | RobotIoArea;

export interface PlcMemoryEntry {
  address: string;
  area: PlcMemoryArea;
  name: string;
  group: string;
  note?: string;
  linkedRobot?: string;
}

export interface RobotIoEntry {
  address: string;
  area: RobotIoArea;
  name: string;
  group: string;
  note?: string;
  alias?: string;
  linkedPlc?: string;
}

export const PLC_BIT_PATTERN = /^[IQMV]\d{1,5}\.[0-7]$/;
export const ROBOT_IO_PATTERN = /^D[IO]\d{1,3}_\d{1,2}$/;

export function isRobotIoAddress(address: string): boolean {
  return ROBOT_IO_PATTERN.test(address);
}

/** 《存储区分配.xlsx》中的西门子 S7-200 SMART 存储区与物理 I/O 点表。 */
export const PLC_MEMORY_MAP: readonly PlcMemoryEntry[] = memoryPoints as PlcMemoryEntry[];

/** 六轴机器人 DSQC652 数字量输入 / 输出点表（DI / DO） */
export const ROBOT_IO_MAP: readonly RobotIoEntry[] = robotPoints as RobotIoEntry[];

const robotIoByName = new Map(ROBOT_IO_MAP.flatMap(entry => [
  [entry.address.toLowerCase(), entry] as const,
  ...(entry.alias ? [[entry.alias, entry] as const] : []),
]));

export function lookupRobotIo(name: string) {
  return robotIoByName.get(name.trim().toLowerCase());
}

/** 通信架构页的六轴机器人卡片上实时展示的关键机器人输入/输出对 */
export const KEY_ROBOT_IO_ROWS: readonly { label: string; di: string; do: string }[] = [
  { label: "启停/自动", di: "DI10_10", do: "DO10_10" },
  { label: "电机上电", di: "DI10_9", do: "DO10_11" },
  { label: "进料/喷胶", di: "DI10_6", do: "DO10_3" },
  { label: "夹爪控制", di: "DI10_4", do: "DO10_4" },
  { label: "视觉/放料", di: "DI10_14", do: "DO10_5" },
];

function shortLabel(entry: { address: string; name: string }) {
  const shortName = entry.name.replace(/\s*\(.*?\)\s*/g, "").slice(0, 10);
  return `${entry.address} ${shortName}`;
}

const automaticPoints = WORKCELL_POINTS.filter(point => point.mode !== "manual");
function automaticOptions(pattern: RegExp): [string, string][] {
  return automaticPoints.filter(point => pattern.test(point.address))
    .map(point => [shortLabel({ address: point.address, name: point.label }), point.address]);
}

export const PLC_INPUT_OPTIONS = automaticOptions(/^[IMV]\d+\.[0-7]$/);

export const PLC_PLAN_INPUT_OPTIONS = [...PLC_INPUT_OPTIONS, ["DO10_4 机器人夹爪", "DO10_4"] as [string, string]];

export const PLC_OUTPUT_OPTIONS = automaticOptions(/^[QMV]\d+\.[0-7]$/);

export const PLC_I_ONLY_OPTIONS = automaticOptions(/^I\d+\.[0-7]$/);

export const PLC_Q_ONLY_OPTIONS = automaticOptions(/^Q\d+\.[0-7]$/);

export const ROBOT_DO_OPTIONS: [string, string][] = ROBOT_IO_MAP
  .filter(entry => entry.area === "DO" && workcellPointByAddress.has(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const REAL_WORK_PLAN = DEFAULT_WORK_PLAN;

const actionIds = new Set(PROCESS.ioActions.map(action => action.id));
export const REAL_IO_POINT_PRESETS = Object.entries(WORKCELL_BINDINGS).flatMap(([action, binding]) => {
  const address = binding.output[0] ?? binding.feedback[0];
  return address && actionIds.has(action) ? [{
    address, action, label: workcellPointByAddress.get(address)?.label ?? lookupRobotIo(address)?.name ?? address,
  }] : [];
});

export const SIMULATION_IO_POINT_PRESETS = REAL_IO_POINT_PRESETS;

export function describePlcAddress(address: string): string {
  const point = workcellPointByAddress.get(address);
  if (point) return `${address} ${point.label}`;
  const entry = PLC_MEMORY_MAP.find(item => item.address === address);
  return entry ? `${entry.address} ${entry.name}` : address;
}

export function describeRobotIoAddress(address: string): string {
  const entry = ROBOT_IO_MAP.find(item => item.address === address);
  return entry ? `${entry.address} ${entry.name}` : address;
}

export function describeSignalAddress(address: string): string {
  return isRobotIoAddress(address) ? describeRobotIoAddress(address) : describePlcAddress(address);
}
