import { PROCESS, type IoPointStatus, type PlcBits } from "./types";
import { readBoundAction } from "./workcellIo";

export const CONVEYOR_ARRIVAL = PROCESS.conveyorArrival;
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
    requested: Boolean(readBoundAction("infeed-belt", io, undefined, modes, overrides)),
    infeedArrived: Boolean(io?.[CONVEYOR_ARRIVAL.infeed]),
    uvArrived: Boolean(io?.[CONVEYOR_ARRIVAL.uv]),
  };
}

export function infeedRuns(requested: boolean, infeedArrived: boolean) {
  return requested && !infeedArrived;
}
