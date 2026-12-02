import memoryPoints from "../../shared/plc-memory-map.json";
import { CONVEYOR_ARRIVAL } from "../sim/conveyorFeedback";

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
  linkedPlc?: string;
}

export const PLC_BIT_PATTERN = /^[IQMV]\d{1,5}\.[0-7]$/;
export const ROBOT_IO_PATTERN = /^D[IO]\d{1,3}_\d{1,2}$/;

export function isRobotIoAddress(address: string): boolean {
  return ROBOT_IO_PATTERN.test(address);
}

/** 《存储区分配.xlsx》中的西门子 S7-200 SMART 存储区与物理 I/O 点表。 */
export const PLC_MEMORY_MAP: readonly PlcMemoryEntry[] = memoryPoints as PlcMemoryEntry[];

/** ABB IRB120 DSQC652 机器人数字量输入 / 输出点表（DI / DO） */
export const ROBOT_IO_MAP: readonly RobotIoEntry[] = [
  // 机器人输入 (DI10_0 .. DI10_15，PLC 输出 → 机器人 DSQC652_X12)
  { address: "DI10_0", area: "DI", name: "gi_shuru (组输入0)", group: "PLC 交互", linkedPlc: "Q12.0", note: "来自 EM_DR08 Q12.0" },
  { address: "DI10_1", area: "DI", name: "组输入1", group: "PLC 交互", linkedPlc: "Q12.1", note: "来自 EM_DR08 Q12.1" },
  { address: "DI10_2", area: "DI", name: "组输入2", group: "PLC 交互", linkedPlc: "Q12.2", note: "来自 EM_DR08 Q12.2" },
  { address: "DI10_3", area: "DI", name: "组输入3", group: "PLC 交互", linkedPlc: "Q12.3", note: "来自 EM_DR08 Q12.3" },
  { address: "DI10_4", area: "DI", name: "di_gripper_collect", group: "末端执行", linkedPlc: "Q12.4", note: "夹爪闭合指令" },
  { address: "DI10_5", area: "DI", name: "di_gripper_put", group: "末端执行", linkedPlc: "Q12.5", note: "夹爪释放指令" },
  { address: "DI10_6", area: "DI", name: "di_material_in", group: "工艺触发", linkedPlc: "Q12.6", note: "进料物料到位通知" },
  { address: "DI10_7", area: "DI", name: "di_motor_off", group: "系统控制", linkedPlc: "Q12.7", note: "机器人电机下电" },
  { address: "DI10_8", area: "DI", name: "di_pp_to_main", group: "系统控制", linkedPlc: "Q8.0", note: "程序指针复位到 Main" },
  { address: "DI10_9", area: "DI", name: "di_motor_on", group: "系统控制", linkedPlc: "Q8.1", note: "机器人电机上电" },
  { address: "DI10_10", area: "DI", name: "di_start", group: "系统控制", linkedPlc: "Q8.2", note: "机器人启动运行" },
  { address: "DI10_11", area: "DI", name: "di_stop", group: "系统控制", linkedPlc: "Q8.3", note: "机器人停止运行" },
  { address: "DI10_12", area: "DI", name: "预留输入 DI10_12", group: "预留" },
  { address: "DI10_13", area: "DI", name: "预留输入 DI10_13", group: "预留" },
  { address: "DI10_14", area: "DI", name: "di_Vision_comp", group: "视觉检测", linkedPlc: "Q2.0", note: "视觉检测完成" },
  { address: "DI10_15", area: "DI", name: "di_Vision_ok", group: "视觉检测", linkedPlc: "Q2.1", note: "视觉检测结果 OK" },

  // 机器人输出 (DO10_0 .. DO10_15，机器人 DSQC652 → PLC / 末端执行器)
  { address: "DO10_0", area: "DO", name: "机器人至PLC信号0", group: "PLC 交互", linkedPlc: "I3.0", note: "输出至 PLC I3.0" },
  { address: "DO10_1", area: "DO", name: "机器人至PLC信号1", group: "PLC 交互", linkedPlc: "I3.1", note: "输出至 PLC I3.1" },
  { address: "DO10_2", area: "DO", name: "机器人至PLC信号2", group: "PLC 交互", linkedPlc: "I3.2", note: "输出至 PLC I3.2" },
  { address: "DO10_3", area: "DO", name: "do_penjiao (喷胶)", group: "点胶执行", note: "控制 UV 胶筒点胶针伸出喷胶" },
  { address: "DO10_4", area: "DO", name: "do_jiazhua (夹爪)", group: "末端执行", note: "直接驱动 ABB 夹爪闭合/打开" },
  { address: "DO10_5", area: "DO", name: "do_material_placed", group: "工艺反馈", linkedPlc: "I3.6", note: "UV 区放料完成 → PLC I3.6" },
  { address: "DO10_6", area: "DO", name: "预留输出 DO10_6", group: "预留" },
  { address: "DO10_7", area: "DO", name: "do_kuaihuan (快换)", group: "末端执行", note: "快换盘锁紧/解锁" },
  { address: "DO10_8", area: "DO", name: "do_zhenkong_shuang", group: "末端执行", note: "双真空吸盘电磁阀" },
  { address: "DO10_9", area: "DO", name: "do_vacuum_dan", group: "末端执行", note: "单真空吸盘电磁阀" },
  { address: "DO10_10", area: "DO", name: "do_auto_on", group: "系统状态", linkedPlc: "I3.3", note: "自动模式反馈 → PLC I3.3" },
  { address: "DO10_11", area: "DO", name: "do_motor_on", group: "系统状态", linkedPlc: "I3.4", note: "电机上电反馈 → PLC I3.4" },
  { address: "DO10_12", area: "DO", name: "do_motor_off", group: "系统状态", linkedPlc: "I3.5", note: "电机下电反馈 → PLC I3.5" },
  { address: "DO10_13", area: "DO", name: "预留输出 DO10_13", group: "预留" },
  { address: "DO10_14", area: "DO", name: "预留输出 DO10_14", group: "预留" },
  { address: "DO10_15", area: "DO", name: "预留输出 DO10_15", group: "预留" },
];

/** 通信架构页 ABB IRB120 卡片上实时展示的关键机器人输入/输出对 */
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
  { stage: "dispense", input: "I1.3", output: "Q1.6" },
  { stage: "inspect", input: "I1.4", output: "Q1.5" },
  { stage: "cure", input: "I3.6", output: "Q8.4" },
  { stage: "gantry", input: CONVEYOR_ARRIVAL.uv, output: "Q1.7" },
] as const;

export const REAL_IO_POINT_PRESETS: readonly { address: string; action: string; label: string }[] = [
  { address: "Q8.6", action: "infeed-belt", label: "产品输送带1电源控制" },
  { address: "I2.2", action: "infeed-sensor", label: "输送带1物料检测" },
  { address: "Q12.4", action: "robot-gripper", label: "di_gripper_collect (→DI10_4)" },
  { address: "Q1.6", action: "dispense-needle", label: "胶筒固定夹爪/点胶" },
  { address: "Q1.5", action: "camera-light", label: "视觉检测照明" },
  { address: "Q8.7", action: "uv-belt", label: "产品输送带2电源控制" },
  { address: "Q8.4", action: "uv-lamp", label: "UV光源电源控制" },
  { address: "I1.7", action: "uv-sensor", label: "YZ平台物料到达检测" },
  { address: "Q0.0", action: "gantry-x", label: "Axis_0_PUL（Y 轴横移调试）" },
  { address: "Q0.1", action: "gantry-y", label: "Axis_1_PUL（Z 轴下降调试）" },
  { address: "Q1.7", action: "gantry-gripper", label: "YZ平台夹爪" },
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
