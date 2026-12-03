export type VisionSource = "samples" | "camera" | "files";
export type ShotNumber = 1 | 2;

interface Pose {
  method?: "outline";
  boardCenterPx: [number, number];
  targetCenterPx?: [number, number];
  angleDeg: number;
  imageSizePx: [number, number];
  boardCornersPx?: Array<[number, number]>;
  targetCornersPx?: Array<[number, number]>;
  inliers?: number;
  matchPct?: number;
  reprojectionPx?: number;
}

interface Glue {
  presence: boolean;
  coveragePct: number;
  longestGapPx: number | null;
  widthP10Px: number | null;
  widthMedianPx: number | null;
  widthP90Px: number | null;
  widthSpreadPx: number | null;
  spillAreaPx2: number;
  residueAreaPx2: number;
  gapCenterPx?: [number, number] | null;
}

export interface QualityCheck {
  key: string;
  label: string;
  unit: string;
  value: number | null;
  minimum: number | null;
  maximum: number | null;
  state: "pass" | "fail" | "unavailable";
}

export interface VisionCapture {
  sequence: ShotNumber;
  status: "located" | "review" | "ok" | "ng";
  located: boolean;
  pose: Pose | null;
  glue: Glue | null;
  findings: Array<{ key: string; label: string; level: "observed" | "attention" | "unavailable" }>;
  checks?: QualityCheck[];
  bindingSource?: "plc" | "standalone";
  cycleElapsed?: number | null;
  reason: string;
  capturedAt: string;
  imageUrl: string;
  overlayUrl: string;
}

export interface VisionSessionSummary {
  id: string;
  workpiece: string;
  source: VisionSource;
  createdAt: string;
  captureCount: number;
  result?: "ok" | "ng" | "review" | null;
}

export interface VisionSession extends Omit<VisionSessionSummary, "captureCount"> {
  recipe: { id: string; name: string; revision: number };
  captures: VisionCapture[];
}

export interface VisionRecipe {
  id: string;
  revision: number;
  name: string;
  minCoveragePct: number;
  maxGapPx: number;
  minWidthPx: number;
  maxWidthPx: number;
  maxWidthSpreadPx: number;
  maxOutsidePixels: number;
}

export interface CaptureContext {
  mode: "bound" | "standalone" | "unavailable";
  cycleId: string | null;
  token: string | null;
  triggerId?: string | null;
  reason?: string;
}

export type SegmentationParameter = "minSaturation" | "minRedDifference";
export interface PhotoComparison {
  imageSha256: string;
  recipe: VisionRecipe;
  parameter: SegmentationParameter;
  original: string;
  rectified: string;
  crop: [number, number, number, number];
  trials: Array<{ value: number; status: "ok" | "ng" | "review"; reason: string; glue: Glue; overlay: string; maskBits: string }>;
}

const BASE = "/api/v1/vision";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(BASE + path, { cache: "no-store", ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status === 404 && typeof body?.detail !== "string") throw new Error("视觉服务尚未启用");
    throw new Error(typeof body?.detail === "string" && body.detail !== "Not Found"
      ? body.detail : "视觉服务请求失败（" + response.status + "）");
  }
  return response.json();
}

export const visionApi = {
  compare: (parameters: URLSearchParams, file?: File) => request<PhotoComparison>("/comparison?" + parameters, {
    method: "POST", body: file, headers: file ? { "Content-Type": file.type } : undefined,
  }),
  monitor: (signal: AbortSignal) => request<{ inspection: VisionSession | null }>("/monitor", { signal }),
  recipe: () => request<{ recipe: VisionRecipe }>("/recipe"),
  list: (signal?: AbortSignal, workpiece?: string) => request<{ sessions: VisionSessionSummary[] }>(
    "/sessions" + (workpiece ? "?" + new URLSearchParams({ workpiece }) : ""), { signal }),
  session: (id: string, signal?: AbortSignal) => request<VisionSession>("/sessions/" + encodeURIComponent(id), { signal }),
  samples: () => request<VisionSession>("/sample-pair", { method: "POST" }),
  captureContext: (signal?: AbortSignal) => request<CaptureContext>("/capture-context", { signal }),
  cameraCapture: (image: Blob, binding: string, requestId: string, triggerId?: string | null) => request<VisionSession>(
    "/camera-capture?" + new URLSearchParams(triggerId ? { binding, triggerId } : { binding, requestId }), {
    method: "POST", headers: { "Content-Type": image.type || "image/jpeg" }, body: image,
  }),
  create: (source: "camera" | "files", workpiece: string) => request<VisionSession>("/sessions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source, workpiece }),
  }),
  capture: (id: string, seq: ShotNumber, image: Blob) =>
    request<VisionSession>("/sessions/" + encodeURIComponent(id) + "/captures/" + seq, {
      method: "POST", headers: { "Content-Type": image.type || "image/jpeg" }, body: image,
    }),
};

export interface CameraInput { deviceId: string; label: string }

export const cameraApi = {
  devices: (signal: AbortSignal) => request<{ native: boolean; devices: CameraInput[] }>("/camera/devices", { signal }),
  open: (deviceId: string) => request<{ token: string; label: string; width: number; height: number }>("/camera/open", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId }),
  }),
  preview: (token: string) => BASE + "/camera/" + token + "/preview",
  stats: (token: string, signal: AbortSignal) => request<{ fps: number; fresh: boolean; recovering?: boolean }>(
    "/camera/" + token + "/stats", { signal },
  ),
  async frame(token: string) {
    const response = await fetch(BASE + "/camera/" + token + "/frame", { cache: "no-store" });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.detail ?? "无法读取本机相机画面");
    }
    return response.blob();
  },
  close: (token: string) => fetch(BASE + "/camera/" + token + "/close", { method: "POST", keepalive: true }),
};
