import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { LabPage } from "../ui/LabPage";
import { Button, Notice, Panel } from "../ui/common";
import { downloadJson, labRequest } from "./labRequest";
import "./process-lab.css";

type Board = "capacitors" | "u6";
const settings = { minSaturation: "饱和度下限", minRedDifference: "红色分量差下限", minCoveragePct: "覆盖率下限 (%)",
  maxGapPx: "最长缺口 (px)", minWidthPx: "胶宽下限 (px)", maxWidthPx: "胶宽上限 (px)",
  maxWidthSpreadPx: "胶宽波动上限 (px)", maxOutsidePixels: "越界面积上限 (px²)" };
const quality = { maxGlarePct: "反光上限 (%)", maxDarkPct: "暗部上限 (%)", minSharpness: "清晰度下限" };
type Values = Record<keyof typeof settings, number> & { imageQuality: Record<keyof typeof quality, number> };
type Profile = { id: string; name: string; board: Board; version: number; active: number; settings: Values };
type Collection = { defaults: Record<Board, Values>; versions: Profile[] };
type Forest = { version: string; created: string; stale: boolean };
type Segmentation = { output: string; counts: number[]; ms: number };
type Trial = { name: string; status: string; reason: string; overlay: string;
  glue?: { coveragePct: number; widthMedianPx: number; longestGapPx: number } };
const boards = { capacitors: "双电容板", u6: "U6 方形胶路" };
function useTask() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function run(action: () => Promise<void>, success = "") {
    setMessage(""); setBusy(true);
    try { await action(); setMessage(success); }
    catch (e) { setMessage(e instanceof Error ? e.message : "请求失败"); }
    finally { setBusy(false); }
  }
  return { run, busy, status: message && <Notice>{message}</Notice> };
}

function Profiles() {
  const [data, setData] = useState<Collection>();
  const [board, setBoard] = useState<Board>("capacitors");
  const [selected, setSelected] = useState<Profile>();
  const [models, setModels] = useState<{history:Forest[]; classes:string[]}>();
  const [forest, setForest] = useState("");
  const [results, setResults] = useState<{ file: string; pair: Trial[]; mask?: Segmentation }[]>([]);
  const { busy, run, status } = useTask();
  function show(collection: Collection, b: Board, v?: number) {
    setResults([]); setData(collection); setBoard(b);
    setSelected(collection.versions.find(p => p.board === b && (v === undefined ? p.active : p.version === v)));
  }
  useEffect(() => { void run(async () => {
    const collection = await labRequest<Collection>("lab/profiles");
    const target = Number(new URLSearchParams(location.hash.split("?")[1]).get("version"));
    const chosen = collection.versions.find(v => v.version === target);
    show(collection, chosen?.board ?? board, chosen?.version);
  }); }, []);
  const values = selected?.settings ?? data?.defaults[board];
  const versions = data?.versions.filter(v => v.board === board) ?? [];
  return <LabPage tool="profiles" className="process-lab">
    {status}
    {data && values && <><Panel><div className="process-row">
      <select aria-label="板型" disabled={busy} value={board} onChange={e => show(data, e.target.value as Board)}>
        {Object.entries(boards).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      <select aria-label="配方版本" disabled={busy} value={selected?.version ?? 0} onChange={e => show(data, board, +e.target.value)}>
        <option value="0">从当前工作站参数新建</option>
        {versions.map(v => <option key={v.version} value={v.version}>{v.active ? "实验启用 · " : ""}V{v.version} · {v.name}</option>)}
      </select>
      {selected && <><Button disabled={busy || !!selected.active} onClick={() => void run(async () => {
        await labRequest("lab/profiles/" + selected.version + "/activate", "POST");
        show(await labRequest<Collection>("lab/profiles"), board);
      }, "已切换实验版本，在线质检保持原配方")}>{selected.active ? "实验已启用" : "启用此实验版本"}</Button>
        <Button onClick={() => downloadJson(selected.id + ".json", { id: selected.id, revision: selected.version,
          name: selected.name, settings: selected.settings })}>导出配方</Button></>}
    </div>
    <form key={board + selected?.version} onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const fields = (obj: object) => Object.fromEntries(Object.keys(obj).map(k => [k, Number(form.get(k))]));
      void run(async () => {
        const { version } = await labRequest<{version: number}>("lab/profiles", "POST", {
          board, name: form.get("name"), settings: { ...fields(settings), imageQuality: fields(quality) } });
        show(await labRequest<Collection>("lab/profiles"), board, version);
      }, "新版本已保存，可以上传照片做对照");
    }}>
      <fieldset disabled={busy} className="process-grid">
        <label>配方名称<Input name="name" maxLength={80} defaultValue={selected?.name ?? boards[board]} required /></label>
        {Object.entries({ ...settings, ...quality }).map(([k,label]) =>
          <label key={k}>{label}<Input name={k} type="number" required min={0}
            max={k.endsWith("Pct") ? 100 : ["minSaturation","minRedDifference"].includes(k) ? 255 : undefined}
            step={["minSaturation","minRedDifference","maxOutsidePixels"].includes(k) ? 1 : "any"}
            defaultValue={k in quality ? values.imageQuality[k as keyof typeof quality] : values[k as keyof typeof settings]} /></label>)}
      </fieldset>
      <Button type="submit" tone="accent" disabled={busy}>保存为新版本</Button>
    </form></Panel>
    {selected && <Panel><h2>新样本验证 · V{selected.version}</h2>
      <div className="process-row">
        <Button disabled={busy} onClick={() => void run(async () => {
          setModels(await labRequest<{history:Forest[]; classes:string[]}>("annotations/defects"));
          setForest(""); setResults([]);
        })}>加载可选缺陷模型</Button>
        {models && (models.history.length ? <select aria-label="额外验证的缺陷模型" disabled={busy} value={forest}
          onChange={e => { setForest(e.target.value); setResults([]); }}>
          <option value="">仅比较配方</option>{models.history.map(m => <option value={m.version} key={m.version}>
            {new Date(m.created).toLocaleString()} · {m.version.slice(0,7)}{m.stale ? " · 样本已变化" : ""}</option>)}</select>
          : <a href="#annotate?view=defects">暂无缺陷模型，前往训练</a>)}
      </div>
      <label>批量上传原图，对比工作站参数与已保存版本。未保存的输入不会参与验证。
        <Input type="file" accept="image/jpeg,image/png" multiple disabled={busy} onChange={e => {
          const files = Array.from(e.target.files ?? []); e.target.value = ""; setResults([]);
          void run(async () => { for (const file of files) {
            const pair = await labRequest<Trial[]>("lab/profiles/" + selected.version + "/validate", "POST", file);
            const mask = forest ? await labRequest<Segmentation>("annotations/defects/predict/" + forest, "POST", file) : undefined;
            setResults(prev => [...prev, { file: file.name, pair, mask }]);
          } });
        }} /></label>
      {results.map(({file,pair,mask},i) => <article key={i}><h3>{file}</h3><div className="process-grid pair">
        {pair.map((t,j) => <figure key={j}><img alt={t.name} src={t.overlay} /><figcaption>
          <strong>{j ? "实验配方" : "工作站配方"} · {t.status.toUpperCase()}</strong>
          <p>{t.reason}</p>{t.glue && <small>覆盖 {t.glue.coveragePct}% · 胶宽 {t.glue.widthMedianPx ?? "—"} px · 缺口 {t.glue.longestGapPx ?? "—"} px</small>}
        </figcaption></figure>)}
        {mask && <figure><img src={mask.output} alt="缺陷模型分割结果" /><figcaption>
          <strong>缺陷分割 · {forest.slice(0,7)} · {mask.ms} ms</strong>
          <p>{mask.counts.map((n,i) => i && n ? models?.classes[i] + " " + n + " px" : "").filter(Boolean).join(" · ") || "仅检出背景"}</p>
          <small>模型结果单独展示，不改写配方判定。</small>
        </figcaption></figure>}
        </div></article>)}
    </Panel>}</>}
    {busy && <p role="status">处理中…</p>}
  </LabPage>;
}

type Review = { answer: { text: string; facts: { label: string; value: string }[]; notes: string[] } };

function ReviewPage() {
  const [boards, setBoards] = useState<string[]>([]);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [reply, setReply] = useState<Review>();
  const { run, busy, status } = useTask();
  function refresh() {
    void run(async () => {
      const list = await labRequest<{ boards: string[] }>("lab/review");
      setBoards(list.boards); setFirst(list.boards[1] ?? list.boards[0] ?? "");
      setSecond(list.boards[1] ? list.boards[0] : ""); setReply(undefined);
    });
  }
  useEffect(refresh, []);
  return <LabPage tool="review" className="process-lab" actions={<Button disabled={busy} onClick={refresh}>刷新记录</Button>}>
    {status}
    <Panel><h2>选择工件</h2>
      <p>列出最近 20 件有绑定质检记录的工件，也可输入历史编号。第二项留空可查询单件和程序状态。</p>
      <form onSubmit={e => {
        e.preventDefault();
        void run(async () => setReply(await labRequest<Review>("lab/review/compare?" +
          new URLSearchParams({ first: first.trim(), second: second.trim() }))));
      }}>
        <datalist id="lab-boards">{boards.map(b => <option key={b} value={b} />)}</datalist>
        <fieldset className="process-grid" disabled={busy}>
          <label>工件一<Input list="lab-boards" maxLength={80} required value={first} placeholder="输入或选择工件编号"
            onChange={e => { setReply(undefined); setFirst(e.target.value); }} /></label>
          <label>工件二（可选）<Input list="lab-boards" maxLength={80} value={second} placeholder="输入或选择工件编号"
            onChange={e => { setReply(undefined); setSecond(e.target.value); }} /></label>
        </fieldset>
        <Button tone="accent" disabled={busy || !first.trim()} type="submit">{second.trim() ? "对比两件" : "查询单件"}</Button>
      </form>
    </Panel>
    {reply && <Panel><h2>结果与依据</h2>
      {reply.answer.text.split("\n").map((line,i) => <div key={i}>{line}</div>)}
      {reply.answer.facts.map(f => <article key={f.label}><strong>{f.label}</strong><p>{f.value}</p></article>)}
      {reply.answer.notes.map(n => <small key={n}>{n}</small>)}
    </Panel>}
  </LabPage>;
}

export default function ProcessLab({ view }: { view: "profiles" | "review" }) {
  if (view === "review") return <ReviewPage />;
  return <Profiles />;
}
