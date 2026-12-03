import robotPoints from "../../shared/robot-io-map.json";
import memoryPoints from "../../shared/plc-memory-map.json";
import { CONVEYOR_ARRIVAL } from "../sim/conveyorFeedback";
import { PROCESS } from "../sim/types";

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

export const PLC_INPUT_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => (entry.area === "I" || entry.area === "M" || entry.area === "V") && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const PLC_PLAN_INPUT_OPTIONS = PLC_INPUT_OPTIONS.filter(([, address]) => !address.startsWith("V"));

export const PLC_OUTPUT_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => (entry.area === "Q" || entry.area === "M" || entry.area === "V") && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const PLC_I_ONLY_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => entry.area === "I" && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const PLC_Q_ONLY_OPTIONS: [string, string][] = PLC_MEMORY_MAP
  .filter(entry => entry.area === "Q" && PLC_BIT_PATTERN.test(entry.address))
  .map(entry => [shortLabel(entry), entry.address]);

export const ROBOT_DI_OPTIONS: [string, string][] = ROBOT_IO_MAP
  .filter(entry => entry.area === "DI")
  .map(entry => [shortLabel(entry), entry.address]);

export const ROBOT_DO_OPTIONS: [string, string][] = ROBOT_IO_MAP
  .filter(entry => entry.area === "DO")
  .map(entry => [shortLabel(entry), entry.address]);

export const REAL_WORK_PLAN = [
  { stage: "infeed", input: CONVEYOR_ARRIVAL.infeed, output: "Q8.6" },
  { stage: "dispense", input: "I1.3", output: "DO10_3" },
  { stage: "inspect", input: "M10.7", output: "Q1.5" },
  { stage: "cure", input: "I3.6", output: "Q8.4" },
  { stage: "gantry", input: CONVEYOR_ARRIVAL.uv, output: "Q1.7" },
] as const;

export const REAL_IO_POINT_PRESETS: readonly { address: string; action: string; label: string }[] = [
  { address: "Q8.6", action: "infeed-belt", label: "产品输送带1电源控制" },
  { address: "I2.2", action: "infeed-sensor", label: "输送带1物料检测" },
  { address: "DO10_4", action: "robot-gripper", label: "机器人夹爪输出" },
  { address: "DO10_3", action: "dispense-needle", label: "机器人喷胶输出" },
  { address: "Q1.5", action: "camera-light", label: "视觉检测照明" },
  { address: "M10.5", action: "vision-ok", label: "视觉结果 OK" },
  { address: "M10.6", action: "vision-ng", label: "视觉结果 NG" },
  { address: "Q8.7", action: "uv-belt", label: "产品输送带2电源控制" },
  { address: "Q8.4", action: "uv-lamp", label: "UV光源电源控制" },
  { address: "I1.7", action: "uv-sensor", label: "YZ平台物料到达检测" },
  { address: "Q1.7", action: "gantry-gripper", label: "YZ平台夹爪" },
];

export const SIMULATION_IO_POINT_PRESETS = [
  ...REAL_IO_POINT_PRESETS,
  { address: PROCESS.visionSignals.done, action: "vision-done", label: "视觉检测完成" },
  { address: "Q0.0", action: "gantry-x", label: "Axis_0_PUL（Y 轴横移调试）" },
  { address: "Q0.1", action: "gantry-y", label: "Axis_1_PUL（Z 轴下降调试）" },
];

export function describePlcAddress(address: string): string {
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
