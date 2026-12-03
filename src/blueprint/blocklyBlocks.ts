import * as Blockly from "blockly";
import * as ZhHans from "blockly/msg/zh-hans";
import { CONVEYOR_ARRIVAL } from "../sim/conveyorFeedback";
import { PLC_START_SIGNAL, PROCESS, STEPS } from "../sim/types";
import {
  describePlcAddress,
  PLC_I_ONLY_OPTIONS,
  PLC_INPUT_OPTIONS,
  PLC_OUTPUT_OPTIONS,
  PLC_PLAN_INPUT_OPTIONS,
  PLC_Q_ONLY_OPTIONS,
  ROBOT_DI_OPTIONS,
  ROBOT_DO_OPTIONS,
} from "./plcMemoryMap";

let registered = false;

const STAGE_OPTIONS: [string, string][] = STEPS.map(step => [step.label, step.id]);

function conveyorInputOptions(address: string): [string, string][] {
  return [[describePlcAddress(address), address], ...PLC_PLAN_INPUT_OPTIONS.filter(([, value]) => value !== address)];
}

const ON_OFF: [string, string][] = [
  ["开启 / 1", "ON"],
  ["关闭 / 0", "OFF"],
];

const RUN_STOP: [string, string][] = [
  ["运转", "ON"],
  ["停止", "OFF"],
];

const ARRIVAL_STATE: [string, string][] = [["到达 / 1", "ON"], ["未到达 / 0", "OFF"]];

const LIT_OFF: [string, string][] = [
  ["点亮", "ON"],
  ["熄灭", "OFF"],
];

const CLOSE_OPEN: [string, string][] = [
  ["闭合", "ON"],
  ["打开", "OFF"],
];

const EXTEND_RETRACT: [string, string][] = [
  ["伸出喷胶", "ON"],
  ["缩回", "OFF"],
];

const ABB_POSES: [string, string][] = [
  ["待机位", "park"],
  ["普通带取料位", "infeed_pick"],
  ["UV 胶筒位", "dispense"],
  ["相机拍照位", "camera"],
  ["UV 上料位", "uv_entry"],
];

const GANTRY_X_POSES: [string, string][] = [
  ["UV 取料位", "pick"],
  ["成品区", "drop"],
  ["原点", "origin"],
];

const GANTRY_Y_POSES: [string, string][] = [
  ["安全高位", "raised"],
  ["取料低位", "pick"],
  ["放料低位", "drop"],
];

const INDUSTRIAL_BLOCKS = {
  event_blocks: { colourPrimary: "#b38f00", colourSecondary: "#8a6e00", colourTertiary: "#5e4b00" },
  process_blocks: { colourPrimary: "#2b2b29", colourSecondary: "#1c1c1a", colourTertiary: "#10100f" },
  conveyor_blocks: { colourPrimary: "#3f4f46", colourSecondary: "#2e3b34", colourTertiary: "#202924" },
  robot_blocks: { colourPrimary: "#4d465c", colourSecondary: "#3a3446", colourTertiary: "#272330" },
  gantry_blocks: { colourPrimary: "#6b5539", colourSecondary: "#52402b", colourTertiary: "#3b2e1e" },
  plc_blocks: { colourPrimary: "#4a4d50", colourSecondary: "#383a3d", colourTertiary: "#26282a" },
  robot_io_blocks: { colourPrimary: "#354b57", colourSecondary: "#273842", colourTertiary: "#1b272e" },
};

const INDUSTRIAL_CATEGORIES = {
  event_category: { colour: "#b38f00" },
  process_category: { colour: "#2b2b29" },
  conveyor_category: { colour: "#3f4f46" },
  robot_category: { colour: "#4d465c" },
  gantry_category: { colour: "#6b5539" },
  plc_category: { colour: "#4a4d50" },
  robot_io_category: { colour: "#354b57" },
};

export const WORKCELL_THEME = Blockly.Theme.defineTheme("workcell-endfield-light", {
  name: "workcell-endfield-light",
  base: Blockly.Themes.Zelos,
  blockStyles: INDUSTRIAL_BLOCKS,
  categoryStyles: INDUSTRIAL_CATEGORIES,
  componentStyles: {
    workspaceBackgroundColour: "#f4f4f2",
    toolboxBackgroundColour: "#ffffff",
    toolboxForegroundColour: "#161616",
    flyoutBackgroundColour: "#ecece8",
    flyoutForegroundColour: "#161616",
    flyoutOpacity: 0.98,
    scrollbarColour: "#a3a39e",
    scrollbarOpacity: 0.7,
    insertionMarkerColour: "#161616",
    insertionMarkerOpacity: 0.35,
  },
  fontStyle: {
    family: "'Saira', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    weight: "600",
    size: 13,
  },
  startHats: true,
});

export const WORKCELL_DARK_THEME = Blockly.Theme.defineTheme("workcell-endfield-dark", {
  name: "workcell-endfield-dark",
  base: Blockly.Themes.Zelos,
  blockStyles: INDUSTRIAL_BLOCKS,
  categoryStyles: INDUSTRIAL_CATEGORIES,
  componentStyles: {
    workspaceBackgroundColour: "#191919",
    toolboxBackgroundColour: "#222222",
    toolboxForegroundColour: "#ededed",
    flyoutBackgroundColour: "#2a2a28",
    flyoutForegroundColour: "#ededed",
    flyoutOpacity: 0.98,
    scrollbarColour: "#555550",
    scrollbarOpacity: 0.7,
    insertionMarkerColour: "#fffa00",
    insertionMarkerOpacity: 0.55,
  },
  fontStyle: {
    family: "'Saira', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    weight: "600",
    size: 13,
  },
  startHats: true,
});

export function registerWorkcellBlocks() {
  if (registered) return;
  registered = true;

  Blockly.setLocale(ZhHans as unknown as Record<string, string>);

  Blockly.defineBlocksWithJsonArray([
    // 1. 流程事件与控制
    {
      type: "workcell_start",
      message0: `当模拟 PLC ${PLC_START_SIGNAL} 从 0 变 1 %1`,
      args0: [
        {
          type: "field_dropdown",
          name: "MODE",
          options: [
            ["单次执行", "ONCE"],
            ["循环执行", "LOOP"],
          ],
        },
      ],
      nextStatement: null,
      style: "event_blocks",
      tooltip: `准备仿真后，${PLC_START_SIGNAL} 的上升沿会执行连接在此积木下方的流程。`,
    },
    {
      type: "workcell_repeat",
      message0: "重复执行 %1 次",
      args0: [
        { type: "field_number", name: "TIMES", value: 2, min: 1, max: 20, precision: 1 },
      ],
      message1: "%1",
      args1: [{ type: "input_statement", name: "DO" }],
      previousStatement: null,
      nextStatement: null,
      style: "event_blocks",
      tooltip: "按指定次数重复执行内部积木流程。",
    },
    {
      type: "workcell_delay",
      message0: "延时等待 %1 秒",
      args0: [
        { type: "field_number", name: "SECONDS", value: 1, min: 0.2, max: 30, precision: 0.1 },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "event_blocks",
      tooltip: "保持当前设备状态等待指定时间。",
    },
    {
      type: "workcell_reset",
      message0: "工作站复位（回上料口）",
      previousStatement: null,
      nextStatement: null,
      style: "event_blocks",
      tooltip: "将 PCB 放回普通传送带上料口，机械臂、点胶针、UV 灯、龙门架恢复初始位。",
    },

    // 2. 完整工艺积木（双行紧凑排版，避免左侧浮窗过宽遮挡拼搭区）
    {
      type: "step_automatic_ready",
      message0: PROCESS.blueprintAutoReady.label,
      message1: "I0.2 启动 · M0.1 自动 · M0.2 运行 · go_shuchu=1",
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "仿真 I0.2 触发后，显示 PLC 自动与运行状态，等待机器人就绪。",
    },
    {
      type: "step_infeed_to_infrared",
      message0: "普通传送带进料 → 黄色红外停位",
      message1: "电机 %1 · 到料回读 %2",
      args1: [
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
        { type: "field_dropdown", name: "IN", options: conveyorInputOptions(CONVEYOR_ARRIVAL.infeed) },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "Q8.6 启动普通传送带，I2.2 检到 PCB 或 M4.7 联锁时停止。",
    },
    {
      type: "step_abb_pick_and_dispense",
      message0: "机器人抓板 → UV 胶筒涂胶（喷胶）",
      message1: "时长 %1s · 机器人输出 %2",
      args1: [
        { type: "field_number", name: "SECONDS", value: 5.5, min: 2, max: 20, precision: 0.5 },
        { type: "field_dropdown", name: "OUT", options: ROBOT_DO_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "机器人在普通带红外位合爪取板，等待夹爪闭合到位后抬升，沿胶路喷胶，完成后收针。",
    },
    {
      type: "step_abb_inspect_camera",
      message0: "机器人送板到相机 → 补光拍照",
      message1: "补光 %1s · 照明 %2",
      args1: [
        { type: "field_number", name: "SECONDS", value: 1.8, min: 0.5, max: 10, precision: 0.1 },
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "go_shuchu=4 进入视觉检查。M10.7 请求补光，Q1.5 同步实际照明输出。",
    },
    {
      type: "step_abb_place_to_uv",
      message0: "机器人放板 → UV 灯下",
      message1: "完成信号 %1",
      args1: [
        { type: "field_dropdown", name: "IN", options: PLC_I_ONLY_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "旧版分流积木，保存后升级为质检分流。",
    },
    {
      type: "step_abb_route_after_inspection",
      message0: PROCESS.blueprintUv.routeLabel,
      message1: "仿真结果 %1 · UV 交接回读 %2",
      args1: [
        { type: "field_dropdown", name: "RESULT", options: [["自动模拟 OK", "ok"], ["自动模拟 NG", "ng"], ["等待模拟 I/O", "io"]] },
        { type: "field_dropdown", name: "IN", options: conveyorInputOptions("I3.6") },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: `读取 ${PROCESS.visionSignals.done} 完成及 ${PROCESS.visionSignals.ok} OK / ${PROCESS.visionSignals.ng} NG，通过 DI10_14 / DI10_15 回传结果。OK 由机器人直接放在 UV 灯下，此时传送带静止。NG 放入废料托盘后机器人回待机位。`,
    },
    {
      type: "step_uv_convey_and_cure",
      message0: PROCESS.blueprintUv.cureLabel,
      message1: "固化 %1s · 灯控 %2",
      args1: [
        { type: "field_number", name: "SECONDS", value: 3.5, min: 1, max: 20, precision: 0.5 },
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "PCB 放在灯下并保持静止，开启 UV 灯固化。灯熄灭后，再由下一步送往末端红外停位。",
    },
    {
      type: "step_uv_convey_to_infrared",
      message0: "UV 传送带 → 黄色红外停位",
      message1: "电机 %1 · 到料回读 %2",
      args1: [
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
        { type: "field_dropdown", name: "IN", options: conveyorInputOptions(CONVEYOR_ARRIVAL.uv) },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "PCB 到达 UV 末端的红外位置后停住并等待龙门架取料。到料点仅用于回读。",
    },
    {
      type: "step_gantry_pick_pcb",
      message0: "龙门架 → UV 红外位抓取 PCB",
      message1: "夹爪 %1",
      args1: [
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "滑台移到 UV 红外位置并下降，夹爪闭合后取板，I2.0 显示闭合到位。",
    },
    {
      type: "step_gantry_place_finished",
      message0: "龙门架 → 放置 PCB 到成品区",
      message1: "夹爪 %1",
      args1: [
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "process_blocks",
      tooltip: "龙门滑台抓着 PCB 移动至龙门架下方成品空区，下降释放工件后抬回安全位。",
    },

    // 3. 传送带与 UV 单点控制
    {
      type: "io_infeed_belt",
      message0: "普通传送带 %1 (Q8.6)",
      args0: [{ type: "field_dropdown", name: "STATE", options: RUN_STOP }],
      previousStatement: null,
      nextStatement: null,
      style: "conveyor_blocks",
    },
    {
      type: "io_infeed_sensor",
      message0: `输送带1物料 %1 (${CONVEYOR_ARRIVAL.infeed})`,
      args0: [{ type: "field_dropdown", name: "STATE", options: ARRIVAL_STATE }],
      previousStatement: null,
      nextStatement: null,
      style: "conveyor_blocks",
    },
    {
      type: "io_uv_belt",
      message0: "UV 传送带 %1 (Q8.7)",
      args0: [{ type: "field_dropdown", name: "STATE", options: RUN_STOP }],
      previousStatement: null,
      nextStatement: null,
      style: "conveyor_blocks",
    },
    {
      type: "io_uv_lamp",
      message0: "UV 固化灯 %1 (Q8.4)",
      args0: [{ type: "field_dropdown", name: "STATE", options: LIT_OFF }],
      previousStatement: null,
      nextStatement: null,
      style: "conveyor_blocks",
    },
    {
      type: "io_uv_sensor",
      message0: `UV 传送带物料 %1 (${CONVEYOR_ARRIVAL.uv})`,
      args0: [{ type: "field_dropdown", name: "STATE", options: ARRIVAL_STATE }],
      previousStatement: null,
      nextStatement: null,
      style: "conveyor_blocks",
    },

    // 4. 机械臂与点胶/相机单步控制
    {
      type: "io_robot_move",
      message0: "机器人移至 %1",
      args0: [{ type: "field_dropdown", name: "POSE", options: ABB_POSES }],
      previousStatement: null,
      nextStatement: null,
      style: "robot_blocks",
    },
    {
      type: "io_robot_gripper",
      message0: "机器人夹爪 %1 (DO10_4)",
      args0: [{ type: "field_dropdown", name: "STATE", options: CLOSE_OPEN }],
      previousStatement: null,
      nextStatement: null,
      style: "robot_blocks",
    },
    {
      type: "io_dispense_needle",
      message0: "点胶针 %1 (DO10_3)",
      args0: [{ type: "field_dropdown", name: "STATE", options: EXTEND_RETRACT }],
      previousStatement: null,
      nextStatement: null,
      style: "robot_blocks",
    },
    {
      type: "io_camera_light",
      message0: "相机补光 %1 (Q1.5)",
      args0: [{ type: "field_dropdown", name: "STATE", options: ON_OFF }],
      previousStatement: null,
      nextStatement: null,
      style: "robot_blocks",
    },

    // 5. 龙门滑台单步控制
    {
      type: "io_gantry_x",
      message0: "滑台 Y 轴 → %1 (VD702)",
      args0: [{ type: "field_dropdown", name: "POSE", options: GANTRY_X_POSES }],
      previousStatement: null,
      nextStatement: null,
      style: "gantry_blocks",
    },
    {
      type: "io_gantry_y",
      message0: "滑台 Z 轴 → %1 (VD802)",
      args0: [{ type: "field_dropdown", name: "POSE", options: GANTRY_Y_POSES }],
      previousStatement: null,
      nextStatement: null,
      style: "gantry_blocks",
    },
    {
      type: "io_gantry_gripper",
      message0: "龙门夹爪 %1 (Q1.7)",
      args0: [{ type: "field_dropdown", name: "STATE", options: CLOSE_OPEN }],
      previousStatement: null,
      nextStatement: null,
      style: "gantry_blocks",
    },

    // 6. PLC 存储区 I/O 积木（I / Q / M / V）
    {
      type: "plc_wait_input",
      message0: "等待 PLC %1",
      args0: [{ type: "field_dropdown", name: "ADDR", options: PLC_INPUT_OPTIONS }],
      message1: "状态为 %1",
      args1: [{ type: "field_dropdown", name: "STATE", options: ON_OFF }],
      previousStatement: null,
      nextStatement: null,
      style: "plc_blocks",
      tooltip: "等待指定 PLC 输入 (I) / M / V 存储区位达到目标电平后继续。",
    },
    {
      type: "plc_set_output",
      message0: "输出 PLC %1",
      args0: [{ type: "field_dropdown", name: "ADDR", options: PLC_OUTPUT_OPTIONS }],
      message1: "设为 %1",
      args1: [{ type: "field_dropdown", name: "STATE", options: ON_OFF }],
      previousStatement: null,
      nextStatement: null,
      style: "plc_blocks",
      tooltip: "指定 PLC Q / M / V 位的目标电平。实机模式根据遥测值推进蓝图。",
    },
    {
      type: "plc_bind_stage",
      message0: "绑定工序 PLC %1",
      args0: [{ type: "field_dropdown", name: "STAGE", options: STAGE_OPTIONS }],
      message1: "输入 %1 输出 %2",
      args1: [
        { type: "field_dropdown", name: "IN", options: PLC_PLAN_INPUT_OPTIONS },
        { type: "field_dropdown", name: "OUT", options: PLC_Q_ONLY_OPTIONS },
      ],
      previousStatement: null,
      nextStatement: null,
      style: "plc_blocks",
      tooltip: "将该工序的 PLC 触发输入和完成输出同步写入真实作业点位表。",
    },

    // 7. 机器人 DSQC652 I/O 积木（DI / DO）
    {
      type: "robot_wait_di",
      message0: "等待机器人 DI %1",
      args0: [{ type: "field_dropdown", name: "ADDR", options: ROBOT_DI_OPTIONS }],
      message1: "状态为 %1",
      args1: [{ type: "field_dropdown", name: "STATE", options: ON_OFF }],
      previousStatement: null,
      nextStatement: null,
      style: "robot_io_blocks",
      tooltip: "等待 DSQC652 机器人数字量输入 (DI10_0–DI10_15) 达到目标电平后继续。",
    },
    {
      type: "robot_set_do",
      message0: "输出机器人 DO %1",
      args0: [{ type: "field_dropdown", name: "ADDR", options: ROBOT_DO_OPTIONS }],
      message1: "设为 %1",
      args1: [{ type: "field_dropdown", name: "STATE", options: ON_OFF }],
      previousStatement: null,
      nextStatement: null,
      style: "robot_io_blocks",
      tooltip: "控制 DSQC652 机器人数字量输出 (DO10_0–DO10_15) 开关状态。",
    },
  ]);
}

export const WORKCELL_TOOLBOX: Blockly.utils.toolbox.ToolboxDefinition = {
  kind: "categoryToolbox",
  contents: [
    {
      kind: "category",
      name: "流程控制",
      categorystyle: "event_category",
      contents: [
        { kind: "block", type: "workcell_start" },
        { kind: "block", type: "workcell_repeat" },
        { kind: "block", type: "workcell_delay" },
        { kind: "block", type: "workcell_reset" },
      ],
    },
    {
      kind: "category",
      name: "完整工艺",
      categorystyle: "process_category",
      contents: [
        { kind: "block", type: "step_automatic_ready" },
        { kind: "block", type: "step_infeed_to_infrared", fields: { OUT: "Q8.6", IN: CONVEYOR_ARRIVAL.infeed } },
        { kind: "block", type: "step_abb_pick_and_dispense", fields: { SECONDS: 5.5, OUT: "DO10_3" } },
        { kind: "block", type: "step_abb_inspect_camera", fields: { SECONDS: 1.8, OUT: "Q1.5" } },
        { kind: "block", type: "step_abb_route_after_inspection", fields: { RESULT: "ok", IN: "I3.6" } },
        { kind: "block", type: "step_uv_convey_and_cure", fields: { SECONDS: 3.5, OUT: "Q8.4" } },
        { kind: "block", type: "step_uv_convey_to_infrared", fields: { OUT: "Q8.7", IN: CONVEYOR_ARRIVAL.uv } },
        { kind: "block", type: "step_gantry_pick_pcb", fields: { OUT: "Q1.7" } },
        { kind: "block", type: "step_gantry_place_finished", fields: { OUT: "Q1.7" } },
      ],
    },
    {
      kind: "category",
      name: "传送带与 UV",
      categorystyle: "conveyor_category",
      contents: [
        { kind: "block", type: "io_infeed_belt" },
        { kind: "block", type: "io_infeed_sensor" },
        { kind: "block", type: "io_uv_belt" },
        { kind: "block", type: "io_uv_lamp" },
        { kind: "block", type: "io_uv_sensor" },
      ],
    },
    {
      kind: "category",
      name: "机器人与视觉",
      categorystyle: "robot_category",
      contents: [
        { kind: "block", type: "io_robot_move" },
        { kind: "block", type: "io_robot_gripper" },
        { kind: "block", type: "io_dispense_needle" },
        { kind: "block", type: "io_camera_light" },
      ],
    },
    {
      kind: "category",
      name: "龙门滑台",
      categorystyle: "gantry_category",
      contents: [
        { kind: "block", type: "io_gantry_x" },
        { kind: "block", type: "io_gantry_y" },
        { kind: "block", type: "io_gantry_gripper" },
      ],
    },
    {
      kind: "category",
      name: "PLC I/O",
      categorystyle: "plc_category",
      contents: [
        { kind: "block", type: "plc_wait_input", fields: { ADDR: CONVEYOR_ARRIVAL.infeed, STATE: "ON" } },
        { kind: "block", type: "plc_set_output", fields: { ADDR: "Q8.6", STATE: "ON" } },
        { kind: "block", type: "plc_bind_stage", fields: { STAGE: "infeed", IN: CONVEYOR_ARRIVAL.infeed, OUT: "Q8.6" } },
      ],
    },
    {
      kind: "category",
      name: "机器人 I/O",
      categorystyle: "robot_io_category",
      contents: [
        { kind: "block", type: "robot_wait_di", fields: { ADDR: "DI10_6", STATE: "ON" } },
        { kind: "block", type: "robot_set_do", fields: { ADDR: "DO10_3", STATE: "ON" } },
      ],
    },
  ],
};
