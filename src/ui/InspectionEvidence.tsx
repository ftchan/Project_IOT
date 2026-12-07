import { useState } from "react";
import { productionReportWording } from "../lib/reportWording";
import type { InspectionEvidence } from "../sim/types";
import type { QualityCheck } from "../vision/api";
import { PhotoPreviewTrigger, type OpenPhotoPreview } from "../vision/PhotoPreview";

function threshold(check: QualityCheck) {
  const { minimum, maximum, unit } = check;
  if (minimum != null && maximum != null) return `${minimum}–${maximum}${unit}`;
  if (minimum != null) return `≥${minimum}${unit}`;
  if (maximum != null) return `≤${maximum}${unit}`;
  return "—";
}

const stateLabel: Record<QualityCheck["state"], string> = { fail: "超限", pass: "通过", unavailable: "未测得" };

export function InspectionEvidenceCard({ evidence: event, analysis, onPreview }: {
  evidence: InspectionEvidence;
  analysis?: string | null;
  onPreview: OpenPhotoPreview;
}) {
  const outlineOnly = event.pose?.method === "outline";
  const preset = event.evidenceSource === "preset";
  const detailUrl = outlineOnly || event.judgmentSource === "operator" ? undefined : event.detailUrl
    ?? (event.pose && event.annotationUrl ? event.annotationUrl + "&detail=true" : undefined);
  const [view, setView] = useState<"detail" | "overlay" | "raw">(detailUrl ? "detail" : "overlay");
  const activeView = view === "detail" && !detailUrl ? "overlay" : view;
  const checks = event.checks ?? [];
  const quickChecks = ["coverage", "gap", "thick"].flatMap(key => checks.filter(check => check.key === key));
  const photoSource = (activeView === "detail" ? detailUrl : activeView === "overlay" ? event.annotationUrl : undefined) ?? event.imageUrl;
  const showAnnotation = photoSource !== event.imageUrl;

  return <div className="quality-evidence">
    <header className="quality-photo-caption">
      <strong>{event.sampleOnly ? "图像检测" : event.judgmentSource === "operator" ? "人工质检" : "视觉质检"}</strong>
      <span className="quality-photo-status" data-result={event.result}>
        {event.result === "ok" ? "OK" : "NG"}
      </span>
      <span className="quality-evidence-id">{productionReportWording(event.cycleId)}</span>
    </header>
    {analysis && <p className="quality-photo-analysis">{analysis}</p>}
    <div className="quality-photo-image">
      <PhotoPreviewTrigger src={photoSource} alt={productionReportWording(event.cycleId) + (showAnnotation ? " OpenCV 质检标注" : " 质检原图")}
        onPreview={onPreview} />
      {event.annotationUrl && <div role="group" aria-label="照片视图" className="quality-photo-views">
        {detailUrl && <button type="button" className="assistant-float-btn" aria-pressed={activeView === "detail"}
          onClick={() => setView("detail")}>局部</button>}
        <button type="button" className="assistant-float-btn" aria-pressed={activeView === "overlay"}
          onClick={() => setView("overlay")}>标注</button>
        <button type="button" className="assistant-float-btn" aria-pressed={activeView === "raw"}
          onClick={() => setView("raw")}>原图</button>
      </div>}
    </div>
    {showAnnotation && event.located && <ul className="quality-photo-legend" aria-label="OpenCV 图例">
      {outlineOnly ? <li><i data-mark="board" />PCB 外框</li> : <>
        <li><i data-mark="target" />目标胶路</li>
        <li><i data-mark="glue" />检出红胶</li>
        <li><i data-mark="gap" />缺口 / 溢胶</li>
        <li><i data-mark="width" />宽度异常</li>
        <li><i data-mark="residue" />区外残胶</li>
      </>}
    </ul>}
    {quickChecks.length > 0 && <dl className="quality-photo-key-metrics">
      {quickChecks.map(check => <div key={check.key} data-state={check.state}>
        <dt>{check.label}</dt><dd>{check.value == null ? "—" : check.value + check.unit}</dd>
      </div>)}
    </dl>}
    {checks.length > 0 && <details className="quality-photo-checks">
      <summary>测量明细（{checks.length} 项）</summary>
      <table>
        <thead><tr><th>检查项</th><th>实测</th><th>阈值</th><th>结果</th></tr></thead>
        <tbody>{checks.map(check => <tr key={check.key} data-state={check.state}>
          <th scope="row">{check.label}</th>
          <td>{check.value == null ? "—" : check.value + check.unit}</td>
          <td>{threshold(check)}</td>
          <td>{stateLabel[check.state]}</td>
        </tr>)}</tbody>
      </table>
      {event.pose && <p>定位内点 {event.pose.inliers} · 匹配率 {event.pose.matchPct}% · 重投影误差 {event.pose.reprojectionPx} px</p>}
    </details>}
    {(!event.located || outlineOnly) && event.reason && <p className="quality-photo-caption">{productionReportWording(event.reason)}</p>}
    {(!preset && event.judgmentSource !== "operator" || event.source === "live" && event.analysisSource) && <p className="quality-photo-caption">
      {!analysis ? "正在生成播报…" : event.analysisSource === "deepseek" ? "DeepSeek 分析" : "本地分析"}
    </p>}
  </div>;
}
