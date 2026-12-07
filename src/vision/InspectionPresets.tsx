import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button, Notice, Panel, StatusBadge } from "../ui/common";
import { visionApi, type InspectionPresetSettings, type ManualVerdict, type PresetPhoto, type QualityCheck } from "./api";
import { checkReading } from "./presentation";

const verdicts: ManualVerdict[] = ["ok", "ng"];

export function InspectionPresets() {
  const [settings, setSettings] = useState<InspectionPresetSettings>();
  const [problem, setProblem] = useState("");
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState("");
  const [annotated, setAnnotated] = useState(true);
  const busy = Boolean(pending);

  useEffect(() => {
    const controller = new AbortController();
    void visionApi.presets(controller.signal).then(setSettings).catch(error => {
      if (!controller.signal.aborted) setProblem(error.message);
    });
    return () => controller.abort();
  }, []);

  async function save(action: () => Promise<InspectionPresetSettings>, message: string, progress = "正在保存设置…") {
    setPending(progress);
    setProblem("");
    setFeedback("");
    try {
      setSettings(await action());
      setFeedback(message);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "无法保存质检预设");
    } finally {
      setPending("");
    }
  }

  return <section className="vision-workbench" aria-labelledby="vision-presets-title">
    <header className="vision-title">
      <div className="vision-title-copy">
        <h1 id="vision-presets-title">质检结果预设</h1>
        <p className="developer-page-desc">仿真作业按蓝图的 OK／NG 判定，优先使用已上传的对应照片生成报告。</p>
      </div>
    </header>
    {problem && <Notice>{problem}</Notice>}
    {!settings ? !problem && <p role="status">正在读取预设和识别基准照片…</p> : <>
      <Panel className="vision-input-panel vision-preset-controls">
        <Label>
          <input type="checkbox" checked={settings.enabled} disabled={busy}
            onChange={event => {
              const enabled = event.currentTarget.checked;
              void save(() => visionApi.setPresetsEnabled(enabled), enabled ? "真实作业已启用质检预设。" : "真实作业已关闭质检预设。");
            }} />
          真实作业使用质检预设
        </Label>
        <Button tone="plain" aria-pressed={annotated} onClick={() => setAnnotated(value => !value)}>OpenCV 标注</Button>
        <p className="developer-page-desc">自动作业照常拍照。启用且两张预设图齐全时，按 NG、OK 循环判定，报告分析对应预设图。关闭或缺图时按实拍判定。</p>
        <p className="developer-page-desc">手动作业由操作员判定。启用后，使用对应预设图生成报告，并在已配置 DeepSeek 时发送该图分析播报。</p>
        <p role="status">{pending || feedback}</p>
      </Panel>
      <div className="vision-preset-grid">
        {verdicts.map(verdict => {
          const photo = settings.photos[verdict];
          const title = verdict.toUpperCase() + " 预设";
          return <Panel key={verdict} className="vision-preset-photo">
            <h2>{title}</h2>
            {photo
              ? <PresetImage photo={photo} title={title} annotated={annotated} />
              : <p className="vision-preset-empty">尚未上传 {verdict.toUpperCase()} 照片</p>}
            <div className="vision-field">
              <Label htmlFor={"vision-preset-" + verdict}>上传并识别 {verdict.toUpperCase()} 照片</Label>
              <Input id={"vision-preset-" + verdict} type="file" accept="image/jpeg,image/png" disabled={busy}
                onChange={event => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void save(() => visionApi.uploadPreset(verdict, file), title + "照片已保存并完成 OpenCV 分析。",
                    "正在上传并用 OpenCV 检测 " + title + "照片…");
                }} />
            </div>
            {photo && <PresetResult key={photo.imageUrl} photo={photo} verdict={verdict} />}
          </Panel>;
        })}
        <Panel className="vision-preset-photo">
          <h2>PCB 基准图</h2>
          <p className="developer-page-desc">当前使用{settings.reference.custom ? "自定义" : "内置"}基准图进行双电容 PCB 配准。</p>
          <PresetImage photo={settings.reference} title="PCB 基准图" annotated={annotated} />
          <div className="vision-field">
            <Label htmlFor="vision-preset-reference">上传 PCB 基准图</Label>
            <Input id="vision-preset-reference" type="file" accept="image/jpeg,image/png" disabled={busy}
              aria-describedby="vision-reference-hint" onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void save(() => visionApi.uploadReference(file), "PCB 基准图已更新，后续质检将使用新基准图。",
                  "正在上传并用 OpenCV 检测 PCB 基准图…");
              }} />
            <small className="developer-page-desc" id="vision-reference-hint">上传同款双电容 PCB 的清晰照片，确保板边和两个电容完整可见。</small>
          </div>
          {settings.reference.custom && <Button tone="plain" disabled={busy}
            onClick={() => void save(visionApi.restoreReference, "已恢复内置 PCB 基准图。")}>恢复内置基准图</Button>}
          <PresetResult key={settings.reference.imageUrl} photo={settings.reference} />
        </Panel>
      </div>
    </>}
  </section>;
}

function PresetImage({ photo, title, annotated }: { photo: PresetPhoto; title: string; annotated: boolean }) {
  return <img src={annotated ? photo.overlayUrl : photo.imageUrl} alt={title + (annotated ? " OpenCV 标注" : "原图")} />;
}

const keyChecks = ["coverage", "gap", "thick"];

function PresetResult({ photo, verdict }: { photo: PresetPhoto; verdict?: ManualVerdict }) {
  const checks = photo.checks ?? [];
  const primary = keyChecks.flatMap(key => checks.filter(check => check.key === key));
  const remaining = checks.filter(check => !keyChecks.includes(check.key));
  const regions = photo.regions ?? [];

  return <section className="vision-preset-result vision-decision" aria-label="OpenCV 检测结果">
    <div className="vision-panel-heading">
      <h3>OpenCV 检测结果</h3>
      <StatusBadge tone={photo.status}>{photo.status.toUpperCase()}</StatusBadge>
    </div>
    <small className="developer-page-desc">{photo.glueLocated ? "已定位 PCB 和胶路区域" :
      photo.located ? "已定位 PCB，胶路区域待确认" : "未可靠定位 PCB"}</small>
    <p>{photo.reason}</p>
    {verdict && photo.status !== verdict && <Notice>此照片的检测结果为 {photo.status.toUpperCase()}，当前存于 {verdict.toUpperCase()} 预设。</Notice>}
    {primary.length > 0 && <PresetCheckRows checks={primary} />}
    {(remaining.length > 0 || regions.length > 0) && <details>
      <summary>更多测量与配方限值</summary>
      {remaining.length > 0 && <PresetCheckRows checks={remaining} />}
      {regions.map(region => <section key={region.id} className="vision-metric-group">
        <div className="vision-panel-heading">
          <h4>{region.label}</h4>
          <StatusBadge tone={region.status}>{region.status.toUpperCase()}</StatusBadge>
        </div>
        <PresetCheckRows checks={region.checks} />
      </section>)}
    </details>}
  </section>;
}

function PresetCheckRows({ checks }: { checks: QualityCheck[] }) {
  return <dl className="vision-metrics">
    {checks.map(check => <div key={check.key} data-state={check.state}>
      <dt>{check.label}{check.state === "fail" && " · 超限"}</dt>
      <dd>{checkReading(check)}</dd>
    </div>)}
  </dl>;
}
