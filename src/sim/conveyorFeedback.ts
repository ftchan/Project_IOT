import { PROCESS, type IoPointStatus, type PlcBits } from "./types";

export const CONVEYOR_ARRIVAL = PROCESS.conveyorArrival;
export const INFEED_SPEED = 0.18;

export interface InfeedSignals {
  requested: boolean;
  infeedArrived: boolean;
  uvArrived: boolean;
}

export function readInfeedSignals(io: PlcBits | null | undefined, points: readonly IoPointStatus[] | undefined,
  debug: boolean): InfeedSignals {
  const belt = points?.find(point => point.action === "infeed-belt");
  if (debug) return {
    requested: Boolean(belt?.active),
    infeedArrived: Boolean(points?.find(point => point.action === "infeed-sensor")?.active),
    uvArrived: Boolean(points?.find(point => point.action === "uv-sensor")?.active),
  };
  return {
    requested: Boolean(io?.[belt?.address ?? "Q8.6"] ?? belt?.plcValue),
    infeedArrived: Boolean(io?.[CONVEYOR_ARRIVAL.infeed]),
    uvArrived: Boolean(io?.[CONVEYOR_ARRIVAL.uv]),
  };
}

export function infeedRuns(requested: boolean, infeedArrived: boolean, uvArrived: boolean) {
  return requested && !infeedArrived && !uvArrived;
}
