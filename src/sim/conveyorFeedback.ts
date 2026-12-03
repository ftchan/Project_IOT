import { PROCESS, type IoPointStatus, type PlcBits } from "./types";
import { readBoundAction } from "./workcellIo";

export const CONVEYOR_ARRIVAL = PROCESS.conveyorArrival;
export const CONVEYOR_INTERLOCK = PROCESS.conveyorInterlock;
export const INFEED_SPEED = 0.18;

export interface InfeedSignals {
  requested: boolean;
  infeedArrived: boolean;
  uvArrived: boolean;
}

export function readInfeedSignals(io: PlcBits | null | undefined, points: readonly IoPointStatus[] | undefined,
  debug: boolean, modes?: Parameters<typeof readBoundAction>[3], overrides?: Parameters<typeof readBoundAction>[4]): InfeedSignals {
  const belt = points?.find(point => point.action === "infeed-belt");
  if (debug) return {
    requested: Boolean(belt?.active),
    infeedArrived: Boolean(points?.find(point => point.action === "infeed-sensor")?.active),
    uvArrived: Boolean(points?.find(point => point.action === "uv-sensor")?.active),
  };
  return {
    requested: Boolean((overrides ? readBoundAction("infeed-belt", undefined, undefined, modes, overrides) : undefined) ??
      (belt && io?.[belt.address]) ?? readBoundAction("infeed-belt", io, undefined, modes) ?? belt?.plcValue),
    infeedArrived: Boolean(io?.[CONVEYOR_ARRIVAL.infeed] || io?.[CONVEYOR_INTERLOCK.infeed]),
    uvArrived: Boolean(io?.[CONVEYOR_ARRIVAL.uv] || io?.[CONVEYOR_INTERLOCK.uv]),
  };
}

export function infeedRuns(requested: boolean, infeedArrived: boolean, uvArrived: boolean) {
  return requested && !infeedArrived && !uvArrived;
}
