import { ArrowDown, ArrowUp, ChevronDown, Layers2, Plus, RotateCcw, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Label } from "@/components/ui/label";
import { Button, Notice, Panel, StatusBadge } from "../ui/common";
import { LabPage } from "../ui/LabPage";
import { visionApi, type InspectionPresetSettings, type ManualVerdict, type PresetPhoto, type QualityCheck } from "./api";
import { checkReading } from "./presentation";

const verdicts: ManualVerdict[] = ["ng", "ok"];

export function InspectionPresets() {
  const [settings, setSettings] = useState<InspectionPresetSettings>();
  const [problem, setProblem] = useState("");
  const [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState("");
  const [annotated, setAnnotated] = useState(true);
  const saving = useRef(false);
  const busy = Boolean(pending);

  useEffect(() => {
    const controller = new AbortController();
    void visionApi.presets(controller.signal).then(setSettings).catch(error => {
      if (!controller.signal.aborted) setProblem(error.message);
    });
    return () => controller.abort();
  }, []);

  async function save(action: () => Promise<InspectionPresetSettings>, message: string, progress = "正在保存设置…") {
    if (saving.current) return;
    saving.current = true;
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
      saving.current = false;
    }
  }

  function upload(verdict: ManualVerdict, files: File[]) {
    if (!settings || !files.length) return;
    void save(async () => {
      let current = settings;
      for (const [index, file] of files.entries()) {
        setPending(`正在上传并检测 ${verdict.toUpperCase()} 照片 ${index + 1}/${files.length}…`);
        try {
          current = await visionApi.uploadPreset(verdict, file);
          setSettings(current);
        } catch (error) {
          const detail = error instanceof Error ? error.message : "上传失败";
          throw new Error(`${file.name}：${detail}。已保存 ${index}/${files.length} 张。`);
        }
      }
      return current;
    }, `已追加 ${files.length} 张 ${verdict.toUpperCase()} 照片。`);
  }

  function move(verdict: ManualVerdict, index: number, offset: number) {
    if (!settings) return;
    const ids = settings.galleries[verdict].map(photo => photo.id);
    const other = index + offset;
    [ids[index], ids[other]] = [ids[other], ids[index]];
    void save(() => visionApi.orderPresets(verdict, ids), `${verdict.toUpperCase()} 照片顺序已保存。`);
  }

  return <LabPage tool="presets" className="vision-presets" actions={settings && (
    <div className="vision-preset-control-actions">
      <Button icon={<RotateCcw size={16} />} disabled={busy} aria-describedby="vision-preset-cycle-hint"
        onClick={() => void save(visionApi.resetPresetCycle, "已清空自动预设循环。下次从 NG 开始，OK、NG 两组都从第一张取图。",
          "正在清空预设循环…")}>清空预设循环</Button>
      <Button icon={<Layers2 size={16} />} aria-pressed={annotated} onClick={() => setAnnotated(value => !value)}>OpenCV 标注</Button>
    </div>
  )}>
    {problem && <Notice>{problem}</Notice>}
    {!settings ? !problem && <p role="status">正在读取预设和识别基准照片…</p> : <>
      <Panel className="vision-input-panel vision-preset-controls">
        <div className="vision-preset-mode">
          <Label htmlFor="vision-preset-enabled">真实作业使用质检预设</Label>
          <input id="vision-preset-enabled" type="checkbox" checked={settings.enabled} disabled={busy}
            aria-describedby="vision-preset-cycle-hint" onChange={event => {
              const enabled = event.currentTarget.checked;
              void save(() => visionApi.setPresetsEnabled(enabled), enabled ? "真实作业已启用质检预设。" : "真实作业已关闭质检预设。");
            }} />
          <p className="developer-page-desc" id="vision-preset-cycle-hint">两组都有照片时，自动作业按 NG → OK → OK 循环判定。清空循环后从 NG 开始，两组都从第一张取图。</p>
          <details className="vision-preset-rules developer-page-desc">
            <summary>取图顺序与进度</summary>
            <p>每组按列表顺序循环取图。页面拍照和现场手动质检共用进度，自动作业单独记录。重新排序后，各模式都从该组第一张开始。</p>
          </details>
        </div>
        <div className="vision-preset-reference">
          <div className="vision-reference-info">
            <PresetImage photo={settings.reference} title="PCB 基准图" annotated={annotated} />
            <span><strong>PCB 基准图</strong><small className="developer-page-desc">{settings.reference.custom ? "自定义" : "内置"}双电容板</small></span>
          </div>
          <div className="vision-preset-control-actions">
            <label className="vision-preset-upload" htmlFor="vision-preset-reference">
              <Upload size={16} aria-hidden="true" />更换基准图
              <input id="vision-preset-reference" type="file" accept="image/jpeg,image/png" disabled={busy}
                aria-label="上传 PCB 基准图" aria-describedby="vision-reference-hint" onChange={event => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void save(() => visionApi.uploadReference(file), "PCB 基准图已更新，后续质检将使用新基准图。",
                    "正在上传并用 OpenCV 检测 PCB 基准图…");
                }} />
            </label>
            {settings.reference.custom && <Button tone="plain" disabled={busy}
              onClick={() => void save(visionApi.restoreReference, "已恢复内置 PCB 基准图。")}>恢复内置基准图</Button>}
          </div>
          <small className="developer-page-desc" id="vision-reference-hint">上传同款双电容 PCB 的清晰照片，确保板边和两个电容完整可见。</small>
        </div>
        <p role="status">{pending || feedback}</p>
      </Panel>
      {verdicts.map(verdict => {
        const photos = settings.galleries[verdict];
        const title = verdict.toUpperCase() + " 预设";
        return <Panel key={verdict} className="vision-preset-photo">
          <header>
            <h2><StatusBadge tone={verdict} dot={false}>{verdict.toUpperCase()}</StatusBadge>
              {verdict === "ng" ? "不合格样本" : "合格样本"}
              <span className="developer-page-desc">{photos.length} 张</span>
            </h2>
            <label className="vision-preset-upload" htmlFor={"vision-preset-" + verdict}>
              <Plus size={16} aria-hidden="true" />追加 {verdict.toUpperCase()} 照片
              <input id={"vision-preset-" + verdict} type="file" accept="image/jpeg,image/png" multiple disabled={busy}
                onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  upload(verdict, files);
                }} />
            </label>
          </header>
          {photos.length === 0 ? <p className="vision-preset-empty">尚未上传 {verdict.toUpperCase()} 照片</p> :
            <ol className="vision-preset-gallery" aria-label={`${title}照片顺序`}>
              {photos.map((photo, index) => {
                const label = `${title}第 ${index + 1} 张`;
                const coverage = photo.checks?.find(check => check.key === "coverage");
                const name = photo.filename?.replace(/^(NG|OK)-\d+-/, "").replace(/\.(jpe?g|png)$/i, "");
                return <li key={photo.id} className="vision-preset-entry">
                  <div className="vision-preset-thumbnail">
                    <PresetImage photo={photo} title={label} annotated={annotated} />
                    <span className="vision-preset-index">{String(index + 1).padStart(2, "0")}</span>
                    <div className="vision-preset-entry-actions">
                      <Button tone="plain" icon={<ArrowUp size={16} />} disabled={busy || index === 0}
                        aria-label={`上移${label}`} title="上移" onClick={() => move(verdict, index, -1)} />
                      <Button tone="plain" icon={<ArrowDown size={16} />} disabled={busy || index === photos.length - 1}
                        aria-label={`下移${label}`} title="下移" onClick={() => move(verdict, index, 1)} />
                      <Button tone="plain" icon={<Trash2 size={16} />} disabled={busy} title="移除" aria-label={`移除${label}`} onClick={() => {
                        if (window.confirm(`移除${label}？`)) {
                          void save(() => visionApi.removePreset(verdict, photo.id), "已移除该预设照片。");
                        }
                      }} />
                    </div>
                  </div>
                  <details>
                    <summary>
                      <strong title={photo.filename}>{name || photo.filename || "原有照片"}</strong>
                      <span className="vision-preset-readings">
                        {coverage?.value != null && <span>胶路覆盖率 {coverage.value}{coverage.unit}</span>}
                        <span>OpenCV 检测 · {photo.status.toUpperCase()}</span>
                      </span>
                      <ChevronDown size={16} aria-hidden="true" />
                    </summary>
                    <PresetResult photo={photo} verdict={verdict} />
                  </details>
                </li>;
              })}
            </ol>}
        </Panel>;
      })}
      <Panel className="vision-reference-result">
        <div>
          <h2>PCB 基准图</h2>
          <p className="developer-page-desc">当前使用{settings.reference.custom ? "自定义" : "内置"}基准图进行双电容 PCB 配准。</p>
          <PresetImage photo={settings.reference} title="PCB 基准图" annotated={annotated} />
        </div>
        <PresetResult key={settings.reference.imageUrl} photo={settings.reference} />
      </Panel>
    </>}
  </LabPage>;
}

function PresetImage({ photo, title, annotated }: { photo: PresetPhoto; title: string; annotated: boolean }) {
  return <img src={annotated ? photo.overlayUrl : photo.imageUrl} alt={title + (annotated ? " OpenCV 标注" : "原图")} loading="lazy" />;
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
