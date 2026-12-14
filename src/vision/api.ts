export type VisionSource = "samples" | "camera" | "files" | "simulation";
export type ShotNumber = 1 | 2;
export type ManualVerdict = "ok" | "ng";

export type Pixel = [number, number];
export type DiagnosticLayer = "over" | "under" | "glare" | "blur";
export type CameraMetadata = { exposureMs?: number; iso?: number; focalLengthMm?: number };
export interface ImageDiagnostics {
  imageSizePx: Pixel;
  analysisSizePx: Pixel;
  boardCornersPx: Pixel[] | null;
  score: number;
  retake: boolean;
  suggestions: string[];
  exposure: string;
  brightness: number;
  contrast: number;
  uniformity: number | null;
  focus: number | null;
  focusStatus: string;
  noise: number | null;
  overPct: number;
  underPct: number;
  glarePct: number;
  blurPct: number;
  metadata: CameraMetadata;
  layers: Partial<Record<DiagnosticLayer, string>>;
  anchorsPx: Partial<Record<DiagnosticLayer, Pixel>>;
}
export interface PreviewLocation {
  frameAgeMs: number;
  beforeSampleMs?: number;
  processingMs?: number;
  imageSizePx: Pixel;
  boardCornersPx: Pixel[] | null;
  boardVisibleEdgesPx?: Pixel[][];
  capacitors: Array<{
    id: "blue_capacitor_front" | "green_capacitor_front";
    centerPx: Pixel;
    contourPx: Pixel[];
    pathPx: Pixel[];
  }>;
}

interface Pose {
  method?: "outline";
  boardCenterPx: [number, number];
  targetCenterPx?: [number, number];
  angleDeg: number;
  imageSizePx: [number, number];
  boardCornersPx?: Array<[number, number]>;
  targetCornersPx?: Array<[number, number]>;
  boardVisibleEdgesPx?: Array<Array<[number, number]>>;
  targetPaths?: Array<{ id: string; label: string; pathPx: Array<[number, number]> }>;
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

export interface LensProfile {
  name: string;
  imageSizePx: [number, number];
}

interface GlueRegion {
  id: string;
  label: string;
  status: "ok" | "ng";
  reason: string;
  glue: Glue;
  checks: QualityCheck[];
}

export interface VisionCapture {
  sequence: ShotNumber;
  status: "located" | "ok" | "ng";
  located: boolean;
  pose: Pose | null;
  lensCalibration?: LensProfile;
  glue: Glue | null;
  regions?: GlueRegion[];
  findings: Array<{ key: string; label: string; level: "observed" | "attention" | "unavailable" }>;
  checks?: QualityCheck[];
  judgmentSource?: "operator" | "automatic-preset";
  evidenceSource?: "preset";
  presetAnalysis?: { status: ManualVerdict; reason: string };
  presetPhotoId?: string;
  liveAnalysis?: { status: ManualVerdict; reason: string; checks?: QualityCheck[] };
  bindingSource?: "plc" | "standalone";
  cycleElapsed?: number | null;
  reason: string;
  capturedAt: string;
  imageUrl: string;
  originalImageUrl?: string;
  overlayUrl: string;
}

export interface VisionSessionSummary {
  id: string;
  workpiece: string;
  source: VisionSource;
  createdAt: string;
  captureCount: number;
  result?: "ok" | "ng" | null;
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
  manualReview?: boolean;
  presetAvailable?: boolean;
  reason?: string;
}

export interface ManualInspectionStatus {
  decided: boolean;
  imageUrl: string | null;
  presetImages?: Partial<Record<ManualVerdict, string>>;
}

export interface ManualPrecheck {
  text: string;
  overlay?: string;
}

export interface PresetPhoto extends Pick<VisionCapture, "checks" | "regions"> {
  imageUrl: string;
  overlayUrl: string;
  status: ManualVerdict;
  located: boolean;
  glueLocated: boolean;
  reason: string;
}

export interface InspectionPresetSettings {
  enabled: boolean;
  reference: PresetPhoto & { custom: boolean };
  galleries: Record<ManualVerdict, GalleryPhoto[]>;
}

export type GalleryPhoto = PresetPhoto & { id: string; filename: string };

export type SegmentationParameter = "minSaturation" | "minRedDifference";
export interface PhotoComparison {
  imageSha256: string;
  recipe: VisionRecipe;
  parameter: SegmentationParameter;
  original: string;
  rectified: string;
  lensCalibration: LensProfile | null;
  crop: [number, number, number, number];
  trials: Array<{ value: number; status: "ok" | "ng"; reason: string; glue: Glue;
    regions?: GlueRegion[]; overlay: string; maskBits: string }>;
}

const BASE = "/api/v1/vision";

async function request<T>(path: string, init?: RequestInit, base = BASE): Promise<T> {
  const response = await fetch(base + path, { cache: "no-store", ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status === 404 && typeof body?.detail !== "string") throw new Error("视觉服务尚未启用");
    throw new Error(typeof body?.detail === "string" && body.detail !== "Not Found"
      ? body.detail : "视觉服务请求失败（" + response.status + "）");
  }
  return response.json();
}

export const visionApi = {
  diagnose: (image: Blob, signal: AbortSignal) => request<ImageDiagnostics>("/image-diagnostics", {
    method: "POST", headers: { "Content-Type": image.type || "image/jpeg" }, body: image, signal,
  }),
  previewLocation: (source: Blob | string, signal: AbortSignal) => typeof source === "string"
    ? request<PreviewLocation>("/preview-location?" + new URLSearchParams({ camera: source }), { method: "POST", signal })
    : request<PreviewLocation>("/preview-location", {
      method: "POST", headers: { "Content-Type": "image/jpeg" }, body: source, signal,
    }),
  presets: (signal?: AbortSignal) => request<InspectionPresetSettings>("/inspection-presets", { signal }),
  setPresetsEnabled: (enabled: boolean) => request<InspectionPresetSettings>("/inspection-presets", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
  }),
  resetPresetCycle: () => request<InspectionPresetSettings>("/inspection-presets/reset-cycle", { method: "POST" }),
  uploadPreset: (verdict: ManualVerdict, image: File) =>
    request<InspectionPresetSettings>(`/inspection-presets/${verdict}?` + new URLSearchParams({ filename: image.name.slice(0, 255) }), {
      method: "POST", headers: { "Content-Type": image.type }, body: image,
    }),
  orderPresets: (verdict: ManualVerdict, ids: string[]) => request<InspectionPresetSettings>(`/inspection-presets/${verdict}/order`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }),
  }),
  removePreset: (verdict: ManualVerdict, id: string) => request<InspectionPresetSettings>(
    `/inspection-presets/${verdict}/photos/${encodeURIComponent(id)}`, { method: "DELETE" }),
  uploadReference: (image: File) => request<InspectionPresetSettings>("/inspection-presets/reference", {
    method: "PUT", headers: { "Content-Type": image.type }, body: image,
  }),
  restoreReference: () => request<InspectionPresetSettings>("/inspection-presets/reference", { method: "DELETE" }),
  compare: (parameters: URLSearchParams, file?: File) => request<PhotoComparison>("/comparison?" + parameters, {
    method: "POST", body: file, headers: file ? { "Content-Type": file.type } : undefined,
  }),
  monitor: (signal: AbortSignal) => request<{ inspection: VisionSession | null }>("/monitor", { signal }),
  recipe: () => request<{ recipe: VisionRecipe }>("/recipe"),
  lensCalibration: (signal: AbortSignal) => request<{ profile: LensProfile | null }>("/lens-calibration", { signal }),
  list: (signal?: AbortSignal, workpiece?: string) => request<{ sessions: VisionSessionSummary[] }>(
    "/sessions" + (workpiece ? "?" + new URLSearchParams({ workpiece }) : ""), { signal }),
  session: (id: string, signal?: AbortSignal) => request<VisionSession>("/sessions/" + encodeURIComponent(id), { signal }),
  inspectSample: () => request<VisionSession>("/photo-inspection?source=samples", { method: "POST" }),
  inspectPhoto: (image: File, workpiece: string, applyLens: boolean) => request<VisionSession>(
    "/photo-inspection?" + new URLSearchParams({ workpiece, applyLens: String(applyLens) }), {
      method: "POST", headers: { "Content-Type": image.type }, body: image,
    }),
  captureContext: (signal?: AbortSignal) => request<CaptureContext>("/capture-context", { signal }),
  reportPreset: (triggerId: string, signal?: AbortSignal) => request<{ inspection: VisionSession | null }>(
    "/camera-capture/" + encodeURIComponent(triggerId) + "/preset-report", { method: "POST", signal }),
  simulationCapture: (id: string, image?: Blob) => request<{ accepted: boolean }>(
    "/simulation-captures/" + encodeURIComponent(id), {
      method: "POST", body: image, headers: image ? { "Content-Type": image.type || "image/jpeg" } : undefined,
    }),
  cameraCapture: (image: Blob, binding: string, requestId: string, triggerId?: string | null) => request<VisionSession>(
    "/camera-capture?" + new URLSearchParams(triggerId ? { binding, triggerId } : { binding, requestId }), {
    method: "POST", headers: { "Content-Type": image.type || "image/jpeg" }, body: image,
  }),
  manualInspection: (triggerId: string, signal?: AbortSignal) =>
    request<ManualInspectionStatus>("/manual-inspections/" + encodeURIComponent(triggerId), { signal }),
  stageManualInspection: (triggerId: string, image?: Blob, signal?: AbortSignal, binding?: string) =>
    request<ManualInspectionStatus>("/manual-inspections/" + encodeURIComponent(triggerId) +
      (binding ? "?" + new URLSearchParams({ binding }) : ""), {
      method: "POST", signal, headers: image ? { "Content-Type": image.type || "image/jpeg" } : undefined, body: image,
    }),
  precheckManualInspection: (triggerId: string, signal: AbortSignal) =>
    request<ManualPrecheck>("/manual-inspections/" + encodeURIComponent(triggerId) + "/precheck", {
      method: "POST", signal,
    }),
  decideManualInspection: (triggerId: string, verdict: ManualVerdict) =>
    request<VisionSession>("/manual-inspections/" + encodeURIComponent(triggerId) + "/verdict", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ verdict }),
    }),
};

export interface CameraInput { deviceId: string; label: string }
interface CameraMode {
  format: string; width: number; height: number; minFps: number; maxFps: number;
}

interface CameraTrial {
  format: string | null; fps: number; width: number; height: number;
  actualFormat: string | null; measuredFps: number; passthrough?: boolean;
}

export interface CameraStats {
  fps: number;
  fresh: boolean;
  recovering?: boolean;
  subscribers: number;
  processingMs?: number;
  sharedTracking?: boolean;
  captureTiming?: {
    width: number; height: number; driverFourcc: string | null;
    readMs: number; encodeMs: number; sendMs: number;
    modes?: CameraMode[]; trials?: CameraTrial[]; selected?: CameraTrial;
  };
}

type OpenCamera = CameraStats & { webRtc?: boolean; token: string; label: string; width: number; height: number };
const annotationBase = "/api/v1/annotations";
const cameraBase = (token: string) => token.startsWith("annotation-") ? annotationBase : BASE;

export const cameraApi = {
  openAnnotation: () => request<OpenCamera>("/camera/open", { method: "POST" }, annotationBase),
  devices: (signal: AbortSignal) => request<{ native: boolean; devices: CameraInput[] }>("/camera/devices", { signal }),
  open: (deviceId: string) => request<OpenCamera>("/camera/open", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId }),
  }),
  rtc: (token: string, sdp: string, signal: AbortSignal) => request<RTCSessionDescriptionInit>(
    "/camera/" + token + "/rtc", {
      method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sdp }),
    }, annotationBase,
  ),
  closeRtc: (token: string) => fetch(annotationBase + "/camera/" + token + "/rtc/close", {
    method: "POST", keepalive: true,
  }),
  tracking: (token: string, signal: AbortSignal) => request<(PreviewLocation & { sampleId: number }) | null>(
    "/camera/" + token + "/tracking", { signal }, cameraBase(token),
  ),
  location: (token: string, signal: AbortSignal) => request<(PreviewLocation & { sampleId: number }) | null>(
    "/camera/" + token + "/location", { signal }, annotationBase,
  ),
  preview: (token: string) => cameraBase(token) + "/camera/" + token + "/preview",
  stats: (token: string, signal: AbortSignal) => request<CameraStats>(
    "/camera/" + token + "/stats", { signal }, cameraBase(token),
  ),
  async frame(token: string) {
    const response = await fetch(cameraBase(token) + "/camera/" + token + "/frame", { cache: "no-store" });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.detail ?? "无法读取工作站相机画面");
    }
    return response.blob();
  },
  close: (token: string) => fetch(cameraBase(token) + "/camera/" + token + "/close", { method: "POST", keepalive: true }),
};
