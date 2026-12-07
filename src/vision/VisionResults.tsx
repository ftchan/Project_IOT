import { Layers2, ScanLine } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button, Notice, Panel, StatusBadge } from "../ui/common";
import { visionApi, type ShotNumber, type VisionCapture, type VisionSession, type VisionSource } from "./api";
import { PhotoPreviewTrigger, type OpenPhotoPreview } from "./PhotoPreview";
import { checkReading, evidenceUrl, glueMeasurementGroups, glueRows, measurements, phase, positioningMeasurements,
  status, statusTone, time, type MeasurementRow } from "./presentation";
import "./vision.css";

export const sources: Record<VisionSource, string> = {
  camera: "USB 工业相机", samples: "测试样本", files: "上传照片", simulation: "仿真",
};

function Evidence({ shot, annotated, combined = false, legend, onPreview }: {
  shot: VisionCapture; annotated: boolean; combined?: boolean; legend?: ReactNode; onPreview?: OpenPhotoPreview;
}) {
  const src = evidenceUrl(shot, annotated) + (combined && annotated ? "&combined=true" : "");
  const alt = !annotated ? "质检原图" : combined ? "带定位和胶路标注的照片" : phase(shot.sequence) + "检测标注";
  return <article className="vision-evidence">
    {onPreview ? <PhotoPreviewTrigger src={src} alt={alt} onPreview={onPreview} /> : <div className="vision-photo">
      <img src={src} alt={alt} />
    </div>}
    <div className="vision-evidence-footer">
      {legend}
      <time dateTime={shot.capturedAt}>{time(shot.capturedAt)}</time>
    </div>
  </article>;
}

function MeasurementRows({ rows }: { rows: MeasurementRow[] }) {
  return <dl className="vision-metrics">
    {rows.map(([label, measure]) => <div key={label}><dt>{label}</dt><dd>{measure}</dd></div>)}
  </dl>;
}

function AttentionFindings({ findings }: { findings: VisionCapture["findings"] }) {
  if (!findings.length) return null;
  return <ul className="vision-findings">
    {findings.map(finding => <li key={finding.key} className={"finding-" + finding.level}>
      <span aria-hidden="true" />{finding.label}</li>)}
  </ul>;
}

function Measurements({ shot, grouped = false, showPosition = false }: {
  shot: VisionCapture; grouped?: boolean; showPosition?: boolean;
}) {
  const selected = shot.sequence;
  const outlineOnly = shot.pose?.method === "outline";
  const positioning = selected === 1 || outlineOnly;
  const positionUnit = shot.lensCalibration ? "去畸变后的图像坐标" : "原图坐标 · 左上角为原点";
  const title = shot.evidenceSource === "preset" ? "预设图测量" :
    shot.judgmentSource === "operator" ? "人工判定" : positioning ? "定位测量" : "胶路测量";
  const regions = shot.regions ?? [];
  const rows = regions.length || (grouped && !outlineOnly) ? [] : measurements(shot);
  const groups = grouped && !regions.length ? glueMeasurementGroups(shot) : [];
  const findings = selected === 2 ? shot.findings.filter(finding => finding.level === "attention") : [];
  const otherFindings = groups.length ? findings.filter(finding =>
    !groups.some(group => group.findingKeys.includes(finding.key))) : [];
  return <Panel className="vision-measurements" role="region" aria-label={title}>
    <div className="vision-panel-heading"><div><ScanLine size={19} /><h2>{title}</h2></div>
      <StatusBadge tone={statusTone(shot)}>{status(shot)}</StatusBadge>
    </div>
    {(selected === 2 || outlineOnly) && <div className="vision-decision">
      <p>{shot.reason}</p>
      {shot.liveAnalysis && <details open>
        <summary>现场图像检测 {shot.liveAnalysis.status.toUpperCase()}</summary>
        <p>{shot.liveAnalysis.reason}</p>
        {Boolean(shot.liveAnalysis.checks?.length) && <dl className="vision-metrics">
          {shot.liveAnalysis.checks?.map(check => <div key={check.key} data-state={check.state}>
            <dt>{check.label}{check.state === "fail" && " · 超限"}</dt><dd>{checkReading(check)}</dd>
          </div>)}
        </dl>}
      </details>}
      {shot.presetAnalysis && <p>OpenCV 样图检测 {shot.presetAnalysis.status.toUpperCase()}。{shot.presetAnalysis.reason}</p>}
      {Boolean(shot.checks?.length) && <details open={shot.status !== "ok"}>
        <summary>{shot.evidenceSource === "preset" ? "样图测量与配方限值" :
          regions.length ? "整板判定依据与配方限值" : "判定依据与配方限值"}</summary>
        <dl className="vision-metrics">{shot.checks?.map(check => <div key={check.key} data-state={check.state}>
          <dt>{check.label}{check.state === "fail" && " · 超限"}</dt><dd>{checkReading(check)}</dd>
        </div>)}</dl>
      </details>}
    </div>}
    {regions.length > 0 && <div className="vision-metric-groups">
      {regions.map(region => {
        const { presence, coverage, gap, median, range, spread, spill } = glueRows(region.glue);
        return <section key={region.id} className="vision-metric-group">
          <div className="vision-panel-heading">
            <h3>{region.label}</h3>
            <StatusBadge tone={region.status}>{region.status === "ok" ? "合格" : "不合格"}</StatusBadge>
          </div>
          <MeasurementRows rows={[presence, coverage, gap, median, range, spread, spill]} />
        </section>;
      })}
    </div>}
    {groups.length > 0 && <div className="vision-metric-groups">
      {groups.map(group => <section key={group.title} className="vision-metric-group">
        <h3>{group.title}</h3>
        <MeasurementRows rows={group.rows} />
        <AttentionFindings findings={findings.filter(finding => group.findingKeys.includes(finding.key))} />
      </section>)}
      {otherFindings.length > 0 && <section className="vision-metric-group">
        <h3>其他检测提示</h3>
        <AttentionFindings findings={otherFindings} />
      </section>}
    </div>}
    {rows.length > 0 && <>
      <MeasurementRows rows={rows} />
      <AttentionFindings findings={findings} />
    </>}
    {groups.length === 0 && rows.length === 0 && selected === 1 && <p className="muted">{shot.reason}</p>}
    {(groups.length > 0 || rows.length > 0 || regions.length > 0) && <small className="vision-unit">
      {positioning ? positionUnit : "透视校正后的像素"}
    </small>}
    {showPosition && shot.pose && !positioning && <section className="vision-metric-group vision-position-measurement">
      <h3>定位测量</h3>
      <MeasurementRows rows={positioningMeasurements(shot.pose)} />
      <small className="vision-unit">{positionUnit}</small>
    </section>}
  </Panel>;
}

function EvidenceBar({ session, shot, annotated, onToggleAnnotation }: {
  session: VisionSession; shot: VisionCapture; annotated: boolean; onToggleAnnotation(): void;
}) {
  return <div className="vision-evidence-bar">
    <div>
      <h2 title={session.id}>{session.workpiece}</h2>
      <small>{session.recipe.name} · v{session.recipe.revision}</small>
      <small>{shot.lensCalibration ? `已去畸变 · ${shot.lensCalibration.name}` : "未应用镜头校正"}</small>
    </div>
    <Button tone="plain" icon={<Layers2 size={17} />} aria-pressed={annotated} onClick={onToggleAnnotation}>检测标注</Button>
  </div>;
}

function AnnotationLegend({ sequence, combined = false, outlineOnly = false, capacitorBoard = false }: {
  sequence: ShotNumber; combined?: boolean; outlineOnly?: boolean; capacitorBoard?: boolean;
}) {
  const defects = [["red", "检出红胶"], ["gap", "疑似缺口或溢胶"], ["width", "胶宽越限"], ["residue", "区域外粘胶"]];
  const labels = capacitorBoard
    ? [["guide", "PCB 可见板边"], ...(outlineOnly ? [] : [
      ["blue-cap", "蓝色电容前半圈"], ["green-cap", "绿色电容前半圈"], ...(sequence === 2 ? defects : []),
    ])]
    : outlineOnly ? [["board", "PCB 外框"]] : sequence === 2
    ? [...(combined ? [["board", "PCB 外框"]] : []), ["guide", combined ? "目标胶路与中心" : "目标胶路"],
      ...defects]
    : [["red", "PCB 外框"], ["guide", "U6 目标"]];
  return <div className="vision-key" aria-label="检测标注图例">
    {labels.map(([kind, label]) => <span key={kind}><i className={kind} />{label}</span>)}
  </div>;
}

export function VisionResults({ session, annotated, onToggleAnnotation }: {
  session: VisionSession;
  annotated: boolean; onToggleAnnotation(): void;
}) {
  const shot = session.captures.at(-1);
  if (!shot) return <p className="vision-message">{session.workpiece} · 暂无采图</p>;
  const capacitorBoard = Boolean(shot.pose?.boardVisibleEdgesPx);
  const combined = Boolean(shot.pose?.boardCornersPx && shot.pose.targetCornersPx);
  return <div className="vision-results">
    <Panel className="vision-evidence-panel" role="region" aria-label="质检照片">
      <EvidenceBar session={session} shot={shot} annotated={annotated} onToggleAnnotation={onToggleAnnotation} />
      <Evidence shot={shot} annotated={annotated} combined={combined}
        legend={annotated && shot.located && <AnnotationLegend sequence={shot.sequence} combined={combined}
          outlineOnly={shot.pose?.method === "outline" || (capacitorBoard && !shot.pose?.targetPaths?.length)}
          capacitorBoard={capacitorBoard} />} />
    </Panel>
    <Measurements shot={shot} grouped showPosition />
  </div>;
}

export interface VisionRecordSelection {
  id: string;
  sequence?: ShotNumber;
  session?: VisionSession;
  cameraOnly?: boolean;
}

export function VisionRecordDetails({ record, onPreview }: { record: VisionRecordSelection; onPreview: OpenPhotoPreview }) {
  const [session, setSession] = useState(record.session);
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (record.session) return;
    const controller = new AbortController();
    void visionApi.session(record.id, controller.signal).then(saved => {
      if (controller.signal.aborted) return;
      if (record.cameraOnly && saved.source !== "camera") {
        setProblem("请在质检历史中查看该记录");
        return;
      }
      setSession(saved);
    }).catch(error => {
      if (!controller.signal.aborted) setProblem(error instanceof Error ? error.message : "无法读取质检记录");
    });
    return () => controller.abort();
  }, [record, attempt]);

  if (problem) return <div className="vision-record-error">
    <Notice>{problem}</Notice>
    <Button onClick={() => { setProblem(""); setAttempt(value => value + 1); }}>重试</Button>
  </div>;
  if (!session) return <p className="vision-message" role="status">正在读取记录…</p>;
  const sequence = record.sequence ?? session.captures.at(-1)?.sequence ?? 2;
  const shot = session.captures.find(capture => capture.sequence === sequence);
  if (!shot) return <p className="vision-message">暂无{phase(sequence)}</p>;
  const operator = shot.judgmentSource === "operator";
  const preset = shot.evidenceSource === "preset";
  const original = shot.originalImageUrl;
  const combined = !operator && sequence === 2 && Boolean(shot.pose?.boardCornersPx && shot.pose.targetCornersPx);
  return <div className="vision-record-content">
    <p className="vision-record-metadata">{session.workpiece} · {operator ? "人工质检" : `${session.recipe.name} · v${session.recipe.revision}`}
      {preset && ` · ${shot.status.toUpperCase()} 预设照片`}
      {shot.lensCalibration && ` · 已去畸变 · ${shot.lensCalibration.name}`}</p>
    <Evidence shot={shot} annotated={!operator || shot.located} combined={combined} onPreview={onPreview}
      legend={<div>
        {shot.located && <AnnotationLegend sequence={sequence} combined={combined}
          outlineOnly={shot.pose?.method === "outline"} capacitorBoard={Boolean(shot.pose?.boardVisibleEdgesPx)} />}
        {original && <Button onClick={event => onPreview({ src: original, alt: "现场实拍原图" }, event.currentTarget)}>
          查看现场原图
        </Button>}
      </div>} />
    <Measurements shot={shot} grouped={sequence === 2} />
  </div>;
}
