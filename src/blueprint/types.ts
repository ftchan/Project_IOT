export type BlueprintStepKind =
  | "automatic_ready"
  | "infeed_to_infrared"
  | "abb_pick_and_dispense"
  | "abb_inspect_camera"
  | "abb_place_to_uv"
  | "abb_route_after_inspection"
  | "uv_convey_and_cure"
  | "uv_convey_to_infrared"
  | "gantry_pick_pcb"
  | "gantry_place_finished"
  | "workcell_reset"
  | "set_infeed_belt"
  | "set_infeed_sensor"
  | "set_robot_gripper"
  | "abb_move_to"
  | "set_dispense_needle"
  | "set_camera_light"
  | "set_uv_belt"
  | "set_uv_lamp"
  | "set_uv_placement"
  | "set_uv_sensor"
  | "set_gantry_x"
  | "set_gantry_y"
  | "set_gantry_gripper"
  | "plc_set_output"
  | "plc_wait_input"
  | "robot_set_do"
  | "delay";

export type AbbPresetPose = "park" | "infeed_pick" | "dispense" | "camera" | "uv_entry";
export type GantryXTarget = "pick" | "drop" | "origin";
export type GantryYTarget = "raised" | "pick" | "drop";

export interface BlueprintStep {
  id: string;
  blockId?: string;
  kind: BlueprintStepKind;
  label: string;
  stage?: string;
  duration: number;
  active?: boolean;
  address?: string;
  inputAddress?: string;
  outputAddress?: string;
  feedbackAddresses?: string[];
  inspectionMode?: "ok" | "ng" | "io";
  target?: string;
}

export interface BlueprintProgram {
  version: 1;
  loop: boolean;
  steps: BlueprintStep[];
  workspace?: Record<string, unknown> | null;
  updatedAt?: number;
}

export type BlueprintRunMode = "debug" | "plc";
export type BlueprintRunState = "idle" | "waiting" | "running" | "paused" | "completed";

export interface BlueprintRunStatus {
  mode?: BlueprintRunMode;
  state: BlueprintRunState;
  runId: number;
  loop: boolean;
  speed: number;
  elapsed: number;
  totalDuration: number;
  stepCount: number;
  stepIndex?: number | null;
  stepElapsed?: number | null;
  waitingFor?: string | null;
  triggeredBy?: string | null;
  visionDecisions?: Record<string, "ok" | "ng">;
}

export interface BlueprintLiveTelemetry {
  active: boolean;
  mode: BlueprintRunMode;
  state: BlueprintRunState;
  stepIndex: number;
  stepCount: number;
  stepLabel: string;
  stageId: string;
  stageIndex: number;
  elapsed: number;
  totalDuration: number;
  activeSignals: readonly string[];
  goShuchu?: import("../sim/types").RobotWorkState;
  io?: Readonly<Record<string, boolean | number>>;
  joints: [number, number, number, number, number, number];
  waitingFor?: string | null;
  triggeredBy?: string | null;
}
