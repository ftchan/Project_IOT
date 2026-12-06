import type * as Blockly from "blockly";
import { PLC_PLAN_INPUT, WORK_PLAN_OUTPUT, type Operation } from "../scene/document";
import { CONVEYOR_ARRIVAL } from "../sim/conveyorFeedback";
import { PROCESS, STEPS } from "../sim/types";
import { describePlcAddress, describeRobotIoAddress, PLC_INPUT_OPTIONS, PLC_OUTPUT_OPTIONS,
  PLC_PLAN_INPUT_OPTIONS, PLC_Q_ONLY_OPTIONS, REAL_WORK_PLAN, ROBOT_DO_OPTIONS } from "./plcMemoryMap";
import type { BlueprintProgram, BlueprintStep } from "./types";

const MAX_EXPANDED_STEPS = 200;
const READY = PROCESS.blueprintAutoReady;
const FEEDBACK = PROCESS.blueprintFeedback;
const UV = PROCESS.blueprintUv;

function conveyorArrivalInput(block: Blockly.Block, conveyor: keyof typeof CONVEYOR_ARRIVAL) {
  const arrival = CONVEYOR_ARRIVAL[conveyor];
  const input = fieldString(block, "IN", arrival);
  return input === (conveyor === "infeed" ? "M4.7" : "M4.4") ? arrival : input;
}

export function updateConveyorBlocks(workspace: Blockly.Workspace) {
  for (const block of workspace.getAllBlocks(false)) {
    const conveyor = block.type === "step_infeed_to_infrared" ? "infeed"
      : block.type === "step_uv_convey_to_infrared" ? "uv" : undefined;
    if (conveyor) block.setFieldValue(conveyorArrivalInput(block, conveyor), "IN");
  }
}

type SerializedBlock = {
  type: string;
  fields?: Record<string, unknown>;
  inputs?: Record<string, { block?: SerializedBlock }>;
  next?: { block?: SerializedBlock };
};

export function migrateBlueprintWorkspace(state: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(state);
  const root = copy.blocks as { blocks?: SerializedBlock[] } | undefined;
  if (!Array.isArray(root?.blocks)) return copy;
  const legacyInputs: Record<string, string> = { "M4.7": "I2.2", "M4.4": "I1.7", "I1.3": "DO10_4" };
  const validFields: Record<string, Record<string, [string, string][]>> = {
    plc_wait_input: { ADDR: PLC_INPUT_OPTIONS },
    plc_set_output: { ADDR: PLC_OUTPUT_OPTIONS },
    robot_set_do: { ADDR: ROBOT_DO_OPTIONS },
    plc_bind_stage: { IN: PLC_PLAN_INPUT_OPTIONS, OUT: PLC_Q_ONLY_OPTIONS },
  };

  function migrate(block: SerializedBlock): SerializedBlock | undefined {
    const next = block.next?.block ? migrate(block.next.block) : undefined;
    if (block.type === "robot_wait_di") return next;
    if (block.next) block.next = next ? { block: next } : undefined;
    for (const [field, options] of Object.entries(validFields[block.type] ?? {})) {
      const value = block.fields?.[field];
      if (typeof value !== "string") continue;
      const address = block.type === "plc_wait_input" || field === "IN" ? legacyInputs[value] ?? value : value;
      if (!options.some(([, point]) => point === address)) return next;
      block.fields![field] = address;
    }
    for (const input of Object.values(block.inputs ?? {})) {
      if (input.block) input.block = migrate(input.block);
    }
    return block;
  }

  root.blocks = root.blocks.flatMap(block => migrate(block) ?? []);
  return copy;
}

function fieldString(block: Blockly.Block, name: string, fallback = "") {
  const value = block.getFieldValue(name);
  return typeof value === "string" ? value : fallback;
}

function fieldNumber(block: Blockly.Block, name: string, fallback: number, min = 0.2, max = 60) {
  const value = Number(block.getFieldValue(name));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function fieldOn(block: Blockly.Block, name = "STATE") {
  return fieldString(block, name, "ON") === "ON";
}

function abbPoseLabel(pose: string) {
  switch (pose) {
    case "infeed_pick": return "普通带红外取料位";
    case "dispense": return "UV 胶筒涂胶位";
    case "camera": return "质检相机拍照位";
    case "uv_entry": return "UV 传送带上料位";
    default: return "待机位";
  }
}

function gantryXLabel(pose: string) {
  switch (pose) {
    case "pick": return "UV 红外取料位";
    case "drop": return "成品区";
    default: return "原点";
  }
}

function gantryYLabel(pose: string) {
  switch (pose) {
    case "pick": return "下降取料位";
    case "drop": return "下降放置位";
    default: return "上升安全位";
  }
}

export interface CompiledBlueprint {
  program: BlueprintProgram;
  workPlan: Operation[];
}

export function compileWorkspace(
  workspace: Blockly.Workspace,
  savedState: Record<string, unknown>,
): CompiledBlueprint {
  const topBlocks = workspace.getTopBlocks(true);
  const startBlock = topBlocks.find(block => block.type === "workcell_start" && block.isEnabled());
  const loop = startBlock ? fieldString(startBlock, "MODE", "ONCE") === "LOOP" : false;
  const steps: BlueprintStep[] = [];
  const planMap = new Map<string, Operation>();

  function recordBinding(stage: string, input?: string, output?: string) {
    if (!STEPS.some(step => step.id === stage)) return;
    const prev = planMap.get(stage) ?? { stage, input: "", output: "" };
    planMap.set(stage, {
      stage,
      input: input && PLC_PLAN_INPUT.test(input) ? input : prev.input,
      output: output && WORK_PLAN_OUTPUT.test(output) ? output : prev.output,
    });
  }

  function pushStep(step: Omit<BlueprintStep, "id">) {
    if (steps.length >= MAX_EXPANDED_STEPS) return;
    steps.push({ ...step, id: `s-${steps.length + 1}` });
  }

  function walkChain(first: Blockly.Block | null) {
    for (let block = first; block && steps.length < MAX_EXPANDED_STEPS; block = block.getNextBlock()) {
      if (!block.isEnabled()) continue;
      const blockId = block.id;
      switch (block.type) {
        case "workcell_start":
          break;
        case "workcell_repeat": {
          const times = Math.round(fieldNumber(block, "TIMES", 2, 1, 20));
          const inner = block.getInputTargetBlock("DO");
          for (let i = 0; i < times && steps.length < MAX_EXPANDED_STEPS; i++) {
            walkChain(inner);
          }
          break;
        }
        case "workcell_delay": {
          const duration = fieldNumber(block, "SECONDS", 1, 0.2, 30);
          pushStep({ blockId, kind: "delay", label: `延时等待 ${duration}s`, duration });
          break;
        }
        case "workcell_reset":
          pushStep({ blockId, kind: "workcell_reset", label: "工作站全部复位", stage: "infeed", duration: 1.0 });
          break;
        case "step_automatic_ready":
          pushStep({ ...READY, blockId, kind: "automatic_ready", stage: "infeed", feedbackAddresses: FEEDBACK.automatic_ready });
          break;
        case "step_infeed_to_infrared": {
          const outputAddress = fieldString(block, "OUT", "Q8.6");
          const inputAddress = conveyorArrivalInput(block, "infeed");
          recordBinding("infeed", inputAddress, outputAddress);
          pushStep({
            blockId,
            kind: "infeed_to_infrared",
            label: "普通传送带红外位确认到料",
            stage: "infeed",
            duration: 3.2,
            inputAddress,
            outputAddress,
            feedbackAddresses: FEEDBACK.infeed_to_infrared,
          });
          break;
        }
        case "step_abb_pick_and_dispense": {
          const duration = fieldNumber(block, "SECONDS", 5.5, 2, 20);
          const outputAddress = fieldString(block, "OUT", "DO10_3");
          recordBinding("dispense", "DO10_4", outputAddress);
          pushStep({
            blockId,
            kind: "abb_pick_and_dispense",
            label: "机器人抓取 PCB 到 UV 胶筒涂胶",
            stage: "dispense",
            duration: Math.max(3.6, duration + 2.8),
            outputAddress,
            feedbackAddresses: FEEDBACK.abb_pick_and_dispense,
          });
          break;
        }
        case "step_abb_inspect_camera": {
          const flashSeconds = fieldNumber(block, "SECONDS", 1.8, 0.5, 10);
          const outputAddress = fieldString(block, "OUT", "Q1.5");
          recordBinding("inspect", "M10.7", outputAddress);
          pushStep({
            blockId,
            kind: "abb_inspect_camera",
            label: "机器人送板到相机补光拍照",
            stage: "inspect",
            duration: Math.max(2.4, flashSeconds + 1.4),
            outputAddress,
            inputAddress: "M10.7",
            feedbackAddresses: FEEDBACK.abb_inspect_camera,
          });
          break;
        }
        case "step_abb_place_to_uv":
        case "step_abb_route_after_inspection": {
          const mode = fieldString(block, "RESULT", "ok");
          pushStep({
            blockId,
            kind: "abb_route_after_inspection",
            label: UV.routeLabel,
            stage: "inspect",
            duration: mode === "ng" ? UV.rejectDuration : UV.routeDuration,
            feedbackAddresses: FEEDBACK.abb_route_after_inspection,
            inspectionMode: mode === "ng" || mode === "io" ? mode : "ok",
          });
          break;
        }
        case "step_uv_convey_and_cure": {
          const cureSeconds = fieldNumber(block, "SECONDS", 3.5, 1, 20);
          const outputAddress = fieldString(block, "OUT", "Q8.4");
          recordBinding("cure", "I3.6", outputAddress);
          pushStep({
            blockId,
            kind: "uv_convey_and_cure",
            label: UV.cureLabel,
            stage: "cure",
            duration: cureSeconds,
            outputAddress,
            feedbackAddresses: FEEDBACK.uv_convey_and_cure,
          });
          break;
        }
        case "step_uv_convey_to_infrared": {
          const outputAddress = fieldString(block, "OUT", "Q8.7");
          const inputAddress = conveyorArrivalInput(block, "uv");
          recordBinding("gantry", inputAddress, undefined);
          pushStep({
            blockId,
            kind: "uv_convey_to_infrared",
            label: "UV 传送带输送至黄色红外停位",
            stage: "cure",
            duration: 3.6,
            inputAddress,
            outputAddress,
            feedbackAddresses: FEEDBACK.uv_convey_to_infrared,
          });
          break;
        }
        case "step_gantry_pick_pcb": {
          const outputAddress = fieldString(block, "OUT", "Q1.7");
          recordBinding("gantry", undefined, outputAddress);
          pushStep({
            blockId,
            kind: "gantry_pick_pcb",
            label: "龙门架移至 UV 红外位置抓取 PCB",
            stage: "gantry",
            duration: 3.0,
            outputAddress,
            feedbackAddresses: FEEDBACK.gantry_pick_pcb,
          });
          break;
        }
        case "step_gantry_place_finished": {
          const outputAddress = fieldString(block, "OUT", "Q1.7");
          recordBinding("gantry", undefined, outputAddress);
          pushStep({
            blockId,
            kind: "gantry_place_finished",
            label: "龙门架将 PCB 放置到成品区",
            stage: "gantry",
            duration: 3.4,
            outputAddress,
            feedbackAddresses: FEEDBACK.gantry_place_finished,
          });
          break;
        }
        case "io_infeed_belt": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_infeed_belt", label: `普通传送带${active ? "运转" : "停止"}`, stage: "infeed", duration: 1.4, active, outputAddress: "Q8.6" });
          break;
        }
        case "io_infeed_sensor": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_infeed_sensor", label: `输送带1物料${active ? "到达" : "未到达"}`, stage: "infeed", duration: 0.5, active, inputAddress: CONVEYOR_ARRIVAL.infeed });
          break;
        }
        case "io_uv_belt": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_uv_belt", label: `UV 传送带${active ? "运转" : "停止"}`, stage: "cure", duration: 1.4, active, outputAddress: "Q8.7" });
          break;
        }
        case "io_uv_lamp": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_uv_lamp", label: `UV 固化灯${active ? "点亮" : "熄灭"}`, stage: "cure", duration: 0.8, active, outputAddress: "Q8.4" });
          break;
        }
        case "io_uv_sensor": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_uv_sensor", label: `UV 传送带物料${active ? "到达" : "未到达"}`, stage: "cure", duration: 0.5, active, inputAddress: CONVEYOR_ARRIVAL.uv });
          break;
        }
        case "io_uv_placement": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_uv_placement", label: active ? "PCB 已放到 UV 灯下" : "UV 放料信号解除",
            stage: "cure", duration: .5, active, inputAddress: PROCESS.uvPlacementSignal });
          break;
        }
        case "io_robot_move": {
          const target = fieldString(block, "POSE", "park");
          pushStep({ blockId, kind: "abb_move_to", label: `机器人移至${abbPoseLabel(target)}`, stage: "dispense", duration: 1.5, target });
          break;
        }
        case "io_robot_gripper": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_robot_gripper", label: `机器人夹爪${active ? "闭合" : "打开"}`, stage: "dispense", duration: 0.6, active, outputAddress: "DO10_4" });
          break;
        }
        case "io_dispense_needle": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_dispense_needle", label: `点胶针${active ? "伸出喷胶" : "缩回"}`, stage: "dispense", duration: 0.8, active, outputAddress: "DO10_3" });
          break;
        }
        case "io_camera_light": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_camera_light", label: `质检相机补光${active ? "开启" : "关闭"}`, stage: "inspect", duration: 0.8, active, outputAddress: "Q1.5" });
          break;
        }
        case "io_gantry_x": {
          const target = fieldString(block, "POSE", "pick");
          pushStep({ blockId, kind: "set_gantry_x", label: `滑台 Y 轴移至${gantryXLabel(target)}`, stage: "gantry", duration: 1.3, target, feedbackAddresses: ["VD702"] });
          break;
        }
        case "io_gantry_y": {
          const target = fieldString(block, "POSE", "raised");
          pushStep({ blockId, kind: "set_gantry_y", label: `滑台 Z 轴移至${gantryYLabel(target)}`, stage: "gantry", duration: 1.1, target, feedbackAddresses: ["VD802"] });
          break;
        }
        case "io_gantry_gripper": {
          const active = fieldOn(block);
          pushStep({ blockId, kind: "set_gantry_gripper", label: `龙门夹爪${active ? "闭合" : "打开"}`, stage: "gantry", duration: 0.6, active, outputAddress: "Q1.7" });
          break;
        }
        case "plc_wait_input": {
          const address = fieldString(block, "ADDR", CONVEYOR_ARRIVAL.infeed);
          const active = fieldOn(block);
          pushStep({
            blockId,
            kind: "plc_wait_input",
            label: `等待 PLC ${describePlcAddress(address)} = ${active ? "1" : "0"}`,
            duration: 0.7,
            active,
            address,
          });
          break;
        }
        case "plc_set_output": {
          const address = fieldString(block, "ADDR", "Q8.6");
          const active = fieldOn(block);
          pushStep({
            blockId,
            kind: "plc_set_output",
            label: `输出 PLC ${describePlcAddress(address)} = ${active ? "1" : "0"}`,
            duration: 0.5,
            active,
            address,
          });
          break;
        }
        case "robot_set_do": {
          const address = fieldString(block, "ADDR", "DO10_3");
          const active = fieldOn(block);
          pushStep({
            blockId,
            kind: "robot_set_do",
            label: `输出机器人 ${describeRobotIoAddress(address)} = ${active ? "1" : "0"}`,
            duration: 0.5,
            active,
            address,
          });
          break;
        }
        case "plc_bind_stage": {
          const stage = fieldString(block, "STAGE", "infeed");
          const input = fieldString(block, "IN", CONVEYOR_ARRIVAL.infeed);
          const output = fieldString(block, "OUT", "Q8.6");
          recordBinding(stage, input, output);
          break;
        }
      }
    }
  }

  if (startBlock) {
    walkChain(startBlock.getNextBlock());
  }

  // Also collect any standalone plc_bind_stage blocks placed anywhere in the workspace.
  for (const top of topBlocks) {
    if (top === startBlock) continue;
    for (let block: Blockly.Block | null = top; block; block = block.getNextBlock()) {
      if (block.type === "plc_bind_stage" && block.isEnabled()) {
        recordBinding(fieldString(block, "STAGE", "infeed"), fieldString(block, "IN", ""), fieldString(block, "OUT", ""));
      }
    }
  }

  const workPlan: Operation[] = REAL_WORK_PLAN.map(preset => {
    const custom = planMap.get(preset.stage);
    return {
      stage: preset.stage,
      input: custom?.input || preset.input,
      output: custom?.output || preset.output,
    };
  });

  return {
    program: {
      version: 1,
      loop,
      steps,
      workspace: savedState,
      updatedAt: Date.now(),
    },
    workPlan,
  };
}

export function createDefaultWorkspaceState(): Record<string, unknown> {
  const throughInspection = [
    { type: "step_infeed_to_infrared", id: "step-infeed", fields: { OUT: "Q8.6", IN: CONVEYOR_ARRIVAL.infeed } },
    { type: "step_abb_pick_and_dispense", id: "step-dispense", fields: { SECONDS: 5.5, OUT: "DO10_3" } },
    { type: "step_abb_inspect_camera", id: "step-inspect", fields: { SECONDS: 1.8, OUT: "Q1.5" } },
  ];
  const sequence = [
    { type: "step_automatic_ready", id: READY.blockId },
    ...throughInspection.map(step => ({ ...step, id: step.id + "-ng" })),
    { type: "step_abb_route_after_inspection", id: "step-uv-place-ng", fields: { RESULT: "ng" } },
    ...throughInspection,
    { type: "step_abb_route_after_inspection", id: "step-uv-place", fields: { RESULT: "ok" } },
    { type: "step_uv_convey_and_cure", id: "step-uv-cure", fields: { SECONDS: 3.5, OUT: "Q8.4" } },
    { type: "step_uv_convey_to_infrared", id: "step-uv-sensor", fields: { OUT: "Q8.7", IN: CONVEYOR_ARRIVAL.uv } },
    { type: "step_gantry_pick_pcb", id: "step-gantry-pick", fields: { OUT: "Q1.7" } },
    { type: "step_gantry_place_finished", id: "step-gantry-drop", fields: { OUT: "Q1.7" } },
  ];
  const next = sequence.reduceRight<{ block: Record<string, unknown> } | undefined>((child, block) => ({
    block: child ? { ...block, next: child } : block,
  }), undefined);
  return {
    blocks: {
      languageVersion: 0,
      blocks: [
        {
          type: "workcell_start",
          id: "start-main",
          x: 310,
          y: 24,
          fields: { MODE: "ONCE" },
          next,
        },
      ],
    },
  };
}

export async function defaultBlueprintProgram(): Promise<BlueprintProgram> {
  const [blockly, { registerWorkcellBlocks }] = await Promise.all([import("blockly"), import("./blocklyBlocks")]);
  registerWorkcellBlocks();
  const workspace = new blockly.Workspace();
  const state = createDefaultWorkspaceState();
  try {
    blockly.serialization.workspaces.load(state, workspace);
    return compileWorkspace(workspace, state).program;
  } finally {
    workspace.dispose();
  }
}
