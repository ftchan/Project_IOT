import type { QualityCheck, ShotNumber, VisionCapture } from "./api";

export const phase = (shot: ShotNumber) => shot === 1 ? "定位照片" : "胶路照片";
export const status = (shot: VisionCapture) => ({ located: "已定位", ok: "合格", ng: "不合格" })[shot.status];
export const statusTone = (shot: VisionCapture) => shot.status === "located" ? "ok" : shot.status;
export function checkReading(check: QualityCheck) {
  const unit = check.unit ? " " + check.unit : "";
  const limit = check.minimum !== null ? "≥ " + check.minimum : "≤ " + check.maximum;
  return (check.value === null ? "未测得" : check.value + unit) + "（要求 " + limit + unit + "）";
}
export const evidenceUrl = (shot: VisionCapture, annotated = true) =>
  (annotated && (shot.judgmentSource !== "operator" || shot.located) ? shot.overlayUrl : shot.imageUrl) + "?at=" + encodeURIComponent(shot.capturedAt);
export const time = (stamp: string) => new Date(stamp).toLocaleString("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

const value = (measurement: number | null, unit: string) => measurement === null ? "—" : measurement + (unit === "%" ? unit : " " + unit);

export type MeasurementRow = [label: string, measure: string];

export function glueRows(glue: NonNullable<VisionCapture["glue"]>) {
  return {
    presence: ["目标区红胶", glue.presence ? "已检出" : "未检出"],
    coverage: ["胶路覆盖率", value(glue.coveragePct, "%")],
    gap: ["最长疑似缺口", value(glue.longestGapPx, "px")],
    location: ["缺口中心（校正图）", glue.gapCenterPx ? glue.gapCenterPx.map(axis => axis.toFixed(1)).join(" / ") + " px" : "—"],
    median: ["胶宽中位值", value(glue.widthMedianPx, "px")],
    range: ["胶宽 P10–P90", glue.widthP10Px === null ? "—" : glue.widthP10Px + "–" + glue.widthP90Px + " px"],
    spread: ["胶宽波动", value(glue.widthSpreadPx, "px")],
    spill: ["疑似溢胶", value(glue.spillAreaPx2, "px²")],
    residue: ["区域外粘胶", value(glue.residueAreaPx2, "px²")],
  } satisfies Record<string, MeasurementRow>;
}

export function positioningMeasurements(pose: NonNullable<VisionCapture["pose"]>, compact = false): MeasurementRow[] {
  const rows: MeasurementRow[] = [
    ["PCB 中心", pose.boardCenterPx.join(" / ") + " px"],
    ["PCB 方向", pose.angleDeg.toFixed(2) + "°"],
  ];
  if (pose.targetCenterPx) rows.splice(1, 0, ["U6 目标中心", pose.targetCenterPx.join(" / ") + " px"]);
  for (const target of pose.targetPaths ?? []) {
    const point = target.pathPx[Math.floor(target.pathPx.length / 2)];
    if (point) rows.push([target.label, point.join(" / ") + " px"]);
  }
  if (!compact && pose.inliers != null && pose.matchPct != null && pose.reprojectionPx != null) {
    rows.push(["配准内点", pose.inliers + " · " + pose.matchPct + "%"],
      ["重投影误差中位值", pose.reprojectionPx + " px"]);
  }
  return rows;
}

export function measurements(shot?: VisionCapture, compact = false): MeasurementRow[] {
  const { pose, glue } = shot ?? {};
  if (pose && (shot?.sequence === 1 || pose.method === "outline")) return positioningMeasurements(pose, compact);
  if (!glue) return [];
  const { presence, coverage, gap, location, median, range, spread, spill, residue } = glueRows(glue);
  const coating = [coverage, gap, median];
  return compact ? coating : [...coating, location, presence, range, spread, spill, residue];
}

export function glueMeasurementGroups(shot?: VisionCapture) {
  if (!shot?.glue) return [];
  const { presence, coverage, gap, location, median, range, spread, spill, residue } = glueRows(shot.glue);
  return [
    { title: "胶路覆盖与连续性", rows: [presence, coverage, gap, location], findingKeys: ["presence", "continuity"] },
    { title: "胶宽与均匀性", rows: [median, range, spread], findingKeys: ["width", "appearance"] },
    { title: "溢胶与区域外粘胶", rows: [spill, residue], findingKeys: ["spill", "residue"] },
  ];
}
