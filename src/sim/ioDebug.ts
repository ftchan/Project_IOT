import type { BlueprintProgram } from "../blueprint/types";
import { IO_ACTIONS, LINE_API } from "./types";

export const ioActionLabels = new Map(IO_ACTIONS.map(({ id, label }) => [id, label]));

export async function writeIoSetting(path: string, method: "POST" | "PUT" | "DELETE", body?: object) {
  const unavailable = "无法更新 I/O 设置，请检查本机服务后重试。";
  const response = await fetch(LINE_API + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  }).catch(() => { throw new Error(unavailable); });
  if (response.ok) return;
  const error = await response.json().catch(() => null);
  throw new Error(typeof error?.detail === "string" ? error.detail : unavailable);
}

export async function saveRemoteBlueprint(blueprint: BlueprintProgram) {
  await writeIoSetting("/blueprint", "PUT", { blueprint });
}

export async function controlBlueprintRun(
  action: "start" | "pause" | "resume" | "stop" | "reset",
  options?: { loop?: boolean; speed?: number },
) {
  await writeIoSetting("/blueprint/run", "PUT", { action, ...options });
}

export async function pulseBlueprintStart() {
  await writeIoSetting("/blueprint/start-pulse", "POST");
}
