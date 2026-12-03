import { Crosshair, Layers2, ScanLine } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button, Notice, Panel, StatusBadge } from "../ui/common";
import { visionApi, type ShotNumber, type VisionCapture, type VisionSession, type VisionSource } from "./api";
import { PhotoPreviewTrigger, type OpenPhotoPreview } from "./PhotoPreview";
import { checkReading, evidenceUrl, glueMeasurementGroups, measurements, phase, status, statusTone, time, type MeasurementRow } from "./presentation";
import "./vision.css";

export const sources: Record<VisionSource, string> = { camera: "USB 工业相机", samples: "测试样本", files: "上传照片" };

function Evidence({ sequence, shot, selected = false, annotated, combined = false, showHeading = true, legend, onPreview }: {
  sequence: ShotNumber; shot?: VisionCapture; selected?: boolean; annotated: boolean; combined?: boolean;
  showHeading?: boolean; legend?: ReactNode; onPreview?: OpenPhotoPreview;
}) {
  const src = shot && evidenceUrl(shot, annotated) + (combined ? "&combined=true" : "");
  const alt = combined ? "带定位和胶路标注的照片" : phase(sequence) + (annotated ? "检测标注" : "采图原图");
  return <article className={"vision-evidence" + (selected ? " is-selected" : "")}>
    {showHeading && <h3 className="vision-phase">{phase(sequence)}</h3>}
    {onPreview && src ? <PhotoPreviewTrigger src={src} alt={alt} onPreview={onPreview} /> : <div className="vision-photo">
      {src ? <img src={src} alt={alt} /> :
        <div className="vision-placeholder"><Crosshair size={28} /><span>等待采图</span></div>}
    </div>}
    {shot && <div className="vision-evidence-footer">
      {legend}
      <time dateTime={shot.capturedAt}>{time(shot.capturedAt)}</time>
    </div>}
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

function Measurements({ shot, selected, grouped = false }: {
  shot?: VisionCapture; selected: ShotNumber; grouped?: boolean;
}) {
  const outlineOnly = shot?.pose?.method === "outline";
  const positioning = selected === 1 || outlineOnly;
  const title = positioning ? "定位测量" : "胶路测量";
  const rows = grouped && !outlineOnly ? [] : measurements(shot);
  const groups = grouped ? glueMeasurementGroups(shot) : [];
  const findings = selected === 2 ? shot?.findings.filter(finding => finding.level === "attention") ?? [] : [];
  const otherFindings = groups.length ? findings.filter(finding =>
    !groups.some(group => group.findingKeys.includes(finding.key))) : [];
  return <Panel className="vision-measurements" role="region" aria-label={title}>
    <div className="vision-panel-heading"><div><ScanLine size={19} /><h2>{title}</h2></div>
      {shot && <StatusBadge tone={statusTone(shot)}>{status(shot)}</StatusBadge>}
    </div>
    {(selected === 2 || outlineOnly) && shot && <div className="vision-decision">
      <p>{shot.reason}</p>
      {Boolean(shot.checks?.length) && <details open={shot.status !== "ok"}>
        <summary>判定依据与配方限值</summary>
        <dl className="vision-metrics">{shot.checks?.map(check => <div key={check.key} data-state={check.state}>
          <dt>{check.label}{check.state === "fail" && " · 超限"}</dt><dd>{checkReading(check)}</dd>
        </div>)}</dl>
      </details>}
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
    {groups.length === 0 && rows.length === 0 && (!shot || selected === 1) && <p className="muted">{shot?.reason ?? "暂无测量"}</p>}
    {(groups.length > 0 || rows.length > 0) && <small className="vision-unit">
      {positioning ? "原图坐标 · 左上角为原点" : "校正像素 · 未标定"}
    </small>}
  </Panel>;
}

function EvidenceBar({ session, annotated, onToggleAnnotation }: {
  session: VisionSession; annotated: boolean; onToggleAnnotation(): void;
}) {
  return <div className="vision-evidence-bar">
    <div>
      <h2 title={session.id}>{session.workpiece}</h2>
      <small>{session.recipe.name} · v{session.recipe.revision}</small>
    </div>
    <Button tone="plain" icon={<Layers2 size={17} />} aria-pressed={annotated} onClick={onToggleAnnotation}>检测标注</Button>
  </div>;
}

function AnnotationLegend({ sequence, combined = false, outlineOnly = false }: {
  sequence: ShotNumber; combined?: boolean; outlineOnly?: boolean;
}) {
  const labels = outlineOnly ? [["board", "PCB 外框"]] : sequence === 2
    ? [...(combined ? [["board", "PCB 外框"]] : []), ["guide", combined ? "目标胶路与中心" : "目标胶路"],
      ["red", "红色分割"], ["gap", "疑似缺口或溢胶"], ["width", "胶宽越限"], ["residue", "区域外粘胶"]]
    : [["red", "PCB 外框"], ["guide", "U6 目标"]];
  return <div className="vision-key" aria-label="检测标注图例">
    {labels.map(([kind, label]) => <span key={kind}><i className={kind} />{label}</span>)}
  </div>;
}

export function VisionResults({ session, selected, onSelect, annotated, onToggleAnnotation }: {
  session: VisionSession; selected: ShotNumber; onSelect(shot: ShotNumber): void;
  annotated: boolean; onToggleAnnotation(): void;
}) {
  const first = session.captures.find(shot => shot.sequence === 1);
  const second = session.captures.find(shot => shot.sequence === 2);
  if (!first && !second) return <p className="vision-message">{session.workpiece} · 暂无采图</p>;
  const selectedCapture = selected === 1 ? first : second;
  return <Tabs activationMode="manual" className="vision-results" value={String(selected)}
      onValueChange={value => { if (value === "1" || value === "2") onSelect(value === "1" ? 1 : 2); }}>
      <Panel className="vision-evidence-panel" role="region" aria-label="双拍证据">
        <EvidenceBar session={session} annotated={annotated} onToggleAnnotation={onToggleAnnotation} />
        <TabsList className="vision-phase-tabs" aria-label="双拍测量">
          <TabsTrigger value="1">{phase(1)}</TabsTrigger>
          <TabsTrigger value="2">{phase(2)}</TabsTrigger>
        </TabsList>
        <div className="vision-evidence-grid">
          <Evidence sequence={1} shot={first} selected={selected === 1} annotated={annotated} />
          <Evidence sequence={2} shot={second} selected={selected === 2} annotated={annotated} />
        </div>
        {annotated && selectedCapture?.located && <AnnotationLegend sequence={selected}
          outlineOnly={selectedCapture.pose?.method === "outline"} />}
      </Panel>
      <TabsContent value={String(selected)} className="vision-measurement-panel">
        <Measurements shot={selectedCapture} selected={selected} />
      </TabsContent>
    </Tabs>;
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
  const combined = sequence === 2 && Boolean(shot.pose?.boardCornersPx && shot.pose.targetCornersPx);
  return <div className="vision-record-content">
    <p className="vision-record-metadata">{session.workpiece} · {session.recipe.name} · v{session.recipe.revision}</p>
    <Evidence sequence={sequence} shot={shot} annotated combined={combined} showHeading={false} onPreview={onPreview}
      legend={shot.located && <AnnotationLegend sequence={sequence} combined={combined}
        outlineOnly={shot.pose?.method === "outline"} />} />
    <Measurements shot={shot} selected={sequence} grouped={sequence === 2} />
  </div>;
}
