import { Check, ChevronLeft, Download, Folder, LoaderCircle, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { exportScene, importScene } from "../scene/archive";
import type { SceneBundle } from "../scene/document";
import { Button, Panel, Notice, ResultBadge } from "./common";

export function Exchange({ bundle, focus, onApply, back, rollback, canRollback }: {
  bundle: SceneBundle; focus: "import" | "export"; onApply(bundle: SceneBundle): void; back(): void;
  rollback(): Promise<void>; canRollback: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState("");
  const [candidate, setCandidate] = useState<SceneBundle | null>(null);
  const [busy, setBusy] = useState<"import" | "export" | "rollback" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");

  async function upload(chosen?: File) {
    if (!chosen || busy) return;
    setCandidate(null);
    setFile(chosen.name);
    setBusy("import");
    setError(null);
    setStatus("");
    try {
      setCandidate(await importScene(chosen));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "场景包校验失败");
    } finally {
      setBusy(null);
    }
  }

  async function download() {
    if (busy) return;
    setBusy("export");
    setError(null);
    setStatus("");
    try {
      const archive = await exportScene(bundle);
      const url = URL.createObjectURL(archive);
      const link = document.createElement("a");
      link.href = url;
      link.download = "cell-01-v" + bundle.document.sceneRevision + ".zip";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      setStatus("场景 ZIP 已生成");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "场景导出失败");
    } finally {
      setBusy(null);
    }
  }

  async function restore() {
    setBusy("rollback");
    setError(null);
    try {
      await rollback();
      setStatus("已恢复上一版场景");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "恢复发布版本失败");
    } finally {
      setBusy(null);
    }
  }

  const modelCount = candidate?.document.assets.filter(asset => asset.filename).length ?? 0;
  return <section className="exchange">
    <div className="exchange-heading"><h1>场景交付</h1><Button icon={<ChevronLeft size={17} />} onClick={back}>返回编辑器</Button></div>
    <div className="exchange-columns">
      <Panel className={"exchange-panel" + (focus === "import" ? " exchange-focused" : "")}>
        <h2><Upload size={23} />导入场景</h2>
        <input ref={input} type="file" accept=".zip,application/zip" aria-label="上传场景 ZIP" hidden
          onChange={event => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            void upload(chosen);
          }} />
        <Button className="drop-area" disabled={Boolean(busy)} onClick={() => input.current?.click()}
          onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void upload(event.dataTransfer.files[0]); }}>
          {busy === "import" ? <LoaderCircle className="spin" size={26} /> : <Folder size={26} />}
          <span><strong>{file || "选择或拖入 ZIP"}</strong><small>包含 scene.json 与引用的 GLB</small></span>
        </Button>
        {candidate && <><div className="validation-title"><h3>校验结果</h3><ResultBadge result="ok" label="校验通过" /></div>
        <dl className="exchange-table">
          <div><dt>版本</dt><dd>Schema {candidate.document.schemaVersion} · 可加载</dd></div>
          <div><dt>模型与 GLB</dt><dd>{modelCount} / {modelCount} 已匹配</dd></div>
          <div><dt>场景层级</dt><dd>{candidate.document.instances.length} 个实例 · 父级与锚点有效</dd></div>
          <div><dt>可动节点</dt><dd>模型节点绑定通过</dd></div>
          {candidate.document.workPlan && <div><dt>作业蓝图</dt><dd>{candidate.document.workPlan.length} 道工序 · PLC I/O 映射通过</dd></div>}
          <div><dt>坐标与尺寸</dt><dd>米 · Y 轴朝上</dd></div>
        </dl></>}
        <div className="exchange-actions">
          <Button onClick={back}>取消</Button>
          <Button tone="accent" icon={<Check size={17} />} disabled={!candidate || Boolean(busy)}
            onClick={() => candidate && onApply(candidate)}>应用到编辑器</Button>
        </div>
      </Panel>
      <Panel className={"exchange-panel" + (focus === "export" ? " exchange-focused" : "")}>
        <h2><Download size={23} />导出场景</h2>
        <div className="package-content">
          <strong>cell-01-v{bundle.document.sceneRevision}.zip</strong>
          <dl className="exchange-table">
            <div><dt>scene.json</dt><dd>模型实例、可动节点与作业蓝图的 PLC I/O 映射</dd></div>
            <div><dt>assets/</dt><dd>场景引用的 GLB 模型</dd></div>
            <div><dt>schemaVersion</dt><dd>场景格式兼容版本</dd></div>
            <div><dt>sceneRevision</dt><dd>当前草稿的发布修订号</dd></div>
          </dl>
        </div>
        <div className="publish-note"><h3>发布与回退</h3>
          <Button disabled={!canRollback || Boolean(busy)} onClick={() => void restore()}>恢复上一版发布</Button>
        </div>
        <div className="exchange-actions"><Button tone="accent" disabled={Boolean(busy)} icon={<Download size={17} />}
          onClick={() => void download()}>{busy === "export" ? "正在打包…" : "导出 ZIP"}</Button></div>
      </Panel>
    </div>
    {error && <Notice>{error}</Notice>}
    {status && <Panel className="exchange-status" role="status"><Check size={17} />{status}</Panel>}
  </section>;
}
