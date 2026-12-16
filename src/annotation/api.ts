export type Point = [number, number];
export type Lid = { x: number; y: number; r: number; occluded?: boolean };
export type Marks = { board?: Point[]; blue?: Lid; green?: Lid };
export type Sample = {
  id: string;
  name: string;
  width: number;
  height: number;
  marks: Marks;
  source: string;
  revision: number;
  split: "train" | "validation" | null;
};

export type Validation = {
  id: string;
  name: string;
  board: boolean;
  blue: boolean;
  green: boolean;
  prediction: Marks;
};
export type Settings = {
  brightness: number; contrast: number; blur: number; maxFeatures: number; threshold: number; margin: number;
};
export type Selection = [string, number, "train" | "validation"][];
export type Experiment = {
  selection: Selection; options: Settings; features: number; bytes: number; used: string[];
  trainingMs: number; predictionMs: number; centerError: number | null; detected: number;
};
export type Model = {
  version: number;
  created: string;
  training: number;
  results: Validation[];
  stale: boolean;
  experiment?: Experiment;
};
export type TrainingRecord = Omit<Model, "results"> & {
  validation: number;
  boards: number;
  capacitors: number;
};
export type Dataset = {
  trainingMs?: number;
  samples: Sample[];
  example?: Sample;
  model: Model | null;
  active: number | null;
  history: TrainingRecord[];
  sharing: { enabled: boolean; custom: boolean; error: string | null };
};

type ReplayPhoto = Pick<Sample, "id" | "name" | "width" | "height" | "marks">;
export type Replay = {
  first: ReplayPhoto;
  training: number;
  validation: number;
  trainingMs?: number;
  checks: { sample: ReplayPhoto; result: Validation }[];
  width: number;
  height: number;
  points: Point[];
  aligned: string;
  templates: Record<"blue" | "green", Lid & { png: string }>;
  bytes: number;
};

const base = "/api/v1/annotations";
export const imageUrl = (id: string, thumb = false) => base + "/samples/" + id + "/image" + (thumb ? "?thumb=true" : "");
export const sampleUrl = (variant: "before" | "after") => base + "/examples/" + variant;
export const exportUrl = base + "/export";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(base + path, init);
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new Error(typeof failure?.detail === "string" ? failure.detail : "操作失败，请检查工作站视觉服务和输入数据。");
  }
  return response.json();
}

function photo(file: File) {
  const type = /\.png$/i.test(file.name) ? "image/png" : "image/jpeg";
  return { method: "POST", body: file, headers: { "Content-Type": file.type || type } };
}

export function upload(file: File, source: "camera" | "files") {
  const query = new URLSearchParams({ name: file.name, source });
  return request<Sample>("/samples?" + query, photo(file));
}

export const predict = (version: number, file: File) =>
  request<Pick<Sample, "width" | "height" | "marks">>("/models/" + version + "/predict", photo(file));
export type MaintenanceAction = "重置全部标注" | "清空标注图片";
export const maintenancePreview = () => request<{ count: number; snapshot: string }>("/maintenance", { cache: "no-store" });
export const maintainSamples = (confirmation: MaintenanceAction, snapshot: string) =>
  request<{ count: number }>("/maintenance", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmation, snapshot }),
  });

export const dataset = () => request<Dataset>("");
export const suggest = (id: string) => request<Marks>("/samples/" + id + "/suggest", { method: "POST" });
export const save = (sample: Sample, marks: Marks) => request<Sample>("/samples/" + sample.id, {
  method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ marks, revision: sample.revision }),
});
export const remove = (sample: Sample) => request<Dataset>("/samples/" + sample.id + "?revision=" + sample.revision, { method: "DELETE" });
export const train = () => request<Dataset>("/train", { method: "POST" });
export const addExamples = () => request<Dataset>("/experiment/examples", { method: "POST" });
export const experiment = (selection: Selection, options: Settings) => request<Dataset>("/train", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ selection, options }),
});
export type FeaturePreview = Pick<Replay, "points" | "templates"> & { processed: string };
export const previewFeatures = (item: Sample, options: Settings, signal: AbortSignal) =>
  request<FeaturePreview>(`/experiment/preview/${item.id}?revision=${item.revision}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(options), signal,
  });
export const demo = () => request<Replay>("/demo", { method: "POST" });
export const replay = (version: number) => request<Replay>("/models/" + version + "/replay");
export const activate = (version: number | null) => request<Dataset>("/active?version=" + (version ?? 0), { method: "PUT" });
