import { useEffect, useRef, useState } from "react";
import { ArrowLeft, FileSearch, FileText, FolderOpen, HardDrive, Mic, Search, SearchX, Trash2, Upload } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import xiaozhiLogo from "../assets/xiaozhi-logo.svg";
import { displayRoute } from "../ui/assistantLan";
import { labRequest } from "../vision/labRequest";
import "./knowledge.css";

type Doc = { id: number; title: string; count: number };
type Hit = { title: string; part: number; text: string };
const voiceExamples = new Map([
  ["胶路断胶怎么排查", "胶路断胶怎么排查？"],
  ["胶宽超限", "胶宽超限应该怎么处理？"],
  ["相机过曝", "相机过曝怎么调整？"],
  ["两轮质检对比", "两轮质检结果该怎么对比？"],
]);
const examples = [...voiceExamples.keys()];
const base = "lab/knowledge";
const retrieve = (term: string) => labRequest<Hit[]>(base + "/search?q=" + encodeURIComponent(term));

// Highlight literal matches in the original text. Chinese search uses overlapping character pairs.
function Excerpt({ text, query }: { text: string; query: string }) {
  const tokens = /(?=([\u3400-\u9fff]{2}))|[a-z0-9_]+/gi;
  const terms = new Set(Array.from(query.matchAll(tokens), match => (match[1] ?? match[0]).toLowerCase()));
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(tokens)) {
    const word = match[1] ?? match[0];
    if (!terms.has(word.toLowerCase())) continue;
    const start = match.index!;
    const end = start + word.length;
    const last = ranges.at(-1);
    if (last && last[1] >= start) last[1] = end;
    else ranges.push([start, end]);
  }
  return <p>{ranges.map(([start, end], i) => <span key={start}>
    {text.slice(ranges[i - 1]?.[1] ?? 0, start)}<mark>{text.slice(start, end)}</mark>
  </span>)}{text.slice(ranges.at(-1)?.[1] ?? 0)}</p>;
}

function Results({ hits, query, searching, preview }: {
  hits?: Hit[]; query: string; searching: boolean; preview: boolean;
}) {
  return <section className="kb-panel kb-results" aria-labelledby="kb-results" aria-live="polite">
    <div className="kb-row">
      <h2 id="kb-results"><FileSearch />匹配原文</h2>
      {hits && <span className="kb-meta">{preview && "示例检索 · "}{hits.length} 个相关片段</span>}
    </div>
    {hits?.length ? hits.map((hit, index) => (
      <article key={index} className="kb-hit">
        <h3><span className="kb-rank">{index + 1}</span>
          <span>{hit.title}</span><span className="kb-meta">第 {hit.part} 段</span>
        </h3>
        <Excerpt text={hit.text} query={query} />
      </article>
    )) : <div className="kb-empty">
      {hits ? <SearchX /> : <FileSearch />}
      {searching ? "正在检索工作站资料…" : hits ? "没有找到匹配的段落，请换个关键词或导入相关资料。" : "输入问题后点击检索，或直接选择常见问题。"}
    </div>}
  </section>;
}

export default function KnowledgePage() {
  const [documents, setDocuments] = useState<Doc[]>();
  const [generation, setGeneration] = useState<boolean>();
  const [query, setQuery] = useState(examples[0]);
  const [hits, setHits] = useState<Hit[]>();
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const upload = useRef<HTMLInputElement>(null);
  // Search returns titles only. Avoid attributing a hit to a same-named upload.
  const matched = new Set(hits?.map(hit => hit.title));
  for (const title of matched) {
    if (documents?.filter(doc => doc.title === title).length !== 1) matched.delete(title);
  }

  async function run(label: string, action: () => Promise<void>, success = "") {
    setBusy(label);
    setError("");
    setMessage("");
    try {
      await action();
      setMessage(success);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法访问「小智 AI 工艺知识库」，请稍后重试。");
    } finally {
      setBusy("");
    }
  }

  async function refreshDocuments() {
    setDocuments(await labRequest<Doc[]>(base));
    setHits(undefined);
  }

  function load(showExample = false) {
    void run("加载资料", async () => {
      await refreshDocuments();
      setGeneration((await labRequest<{ generation: boolean }>(base + "/options")).generation);
      if (showExample) {
        setHits(await retrieve(examples[0]));
        setPreview(true);
      }
    });
  }

  useEffect(() => {
    const previous = document.title;
    document.title = "小智 AI 工艺知识库 · 慧眼涂芯";
    load(true);
    return () => { document.title = previous; };
  }, []);

  function search(text: string) {
    const term = text.trim();
    if (!term || busy) return;
    setQuery(term);
    setHits(undefined);
    setPreview(false);
    void run("检索", async () => setHits(await retrieve(term)));
  }

  function importDocument(file: File) {
    void run("导入文档", async () => {
      await labRequest(base + "?name=" + encodeURIComponent(file.name), "POST", file);
      await refreshDocuments();
    }, "已导入《" + file.name + "》并建立索引。");
  }

  function remove(doc: Doc) {
    if (!window.confirm("从工作站知识库移除《" + doc.title + "》？")) return;
    void run("移除文档", async () => {
      await labRequest(base + "/" + doc.id, "DELETE");
      await refreshDocuments();
    }, "已移除《" + doc.title + "》。");
  }

  return <div className="knowledge-page">
    <header className="kb-header">
      <div className="kb-width kb-row">
        <h1><img src={xiaozhiLogo} alt="" width={48} height={48} />小智 AI 工艺知识库</h1>
        <Button asChild variant="ghost" size="sm"><a href={displayRoute() ? "#xiaozhi?lan" : "#monitor"}><ArrowLeft />{displayRoute() ? "返回副屏" : "返回工作站"}</a></Button>
      </div>
    </header>
    <main className="kb-width kb-layout">
      {(error || message || (busy && busy !== "检索")) && <div className="kb-status kb-row" role={error ? "alert" : "status"}>
        {error || (busy ? busy + "中…" : message)}
        {error && <Button variant="outline" size="sm" disabled={!!busy} onClick={() => load()}>重新加载</Button>}
      </div>}
      <div className="kb-main">
        <section className="kb-panel kb-search" aria-labelledby="kb-find">
          <div className="kb-row">
            <h2 id="kb-find">检索点胶工艺问题</h2>
            <span className="kb-local"><HardDrive size={16} />工作站检索</span>
          </div>
          <form role="search" onSubmit={e => { e.preventDefault(); search(query); }}>
            <Input aria-label="知识库问题" type="search" placeholder="输入工艺问题或关键词" value={query}
              maxLength={1000} required disabled={!!busy} onChange={e => { setQuery(e.target.value); setHits(undefined); }} />
            <Button type="submit" disabled={!!busy || !query.trim()}><Search aria-hidden="true" />检索</Button>
          </form>
          <div className="kb-examples"><span className="kb-meta">常见问题</span>{examples.map(text =>
            <Button key={text} size="sm" variant="outline" disabled={!!busy} aria-pressed={!!hits && query === text}
              onClick={() => search(text)}>{text}</Button>
          )}</div>
        </section>
        <Results hits={hits} query={query} searching={busy === "检索" || busy === "加载资料"} preview={preview} />
      </div>
      <div className="kb-side">
        <section className="kb-panel kb-files" aria-labelledby="kb-docs">
          <div className="kb-row">
            <h2 id="kb-docs"><FolderOpen />工艺资料</h2>
            <input ref={upload} type="file" hidden accept=".pdf,.docx,.txt,.md" aria-label="选择工艺文档"
              onChange={e => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) importDocument(file);
              }} />
            <Button variant="outline" size="sm" disabled={!!busy} onClick={() => upload.current?.click()}><Upload />导入文档</Button>
          </div>
          <p className="kb-meta">文字版 PDF、DOCX、MD、TXT · 单份 ≤ 10 MiB</p>
          {documents && <>
            <div className="kb-summary">
              <span><strong>{documents.length}</strong> 份文档</span>
              <span><strong>{documents.reduce((total, doc) => total + doc.count, 0)}</strong> 个可检索片段</span>
            </div>
            <ul>{documents.map(doc => <li key={doc.id} data-matched={matched.has(doc.title)}>
              <FileText size={18} aria-hidden="true" />
              <div>{doc.id < 0 ? doc.title.replace(/^内置 · /, "") : doc.title}</div>
              {matched.has(doc.title) && <span className="kb-match">已匹配</span>}
              <span className="kb-meta">{doc.id < 0 ? "内置" : doc.count + " 段"}</span>
              {doc.id > 0 && <Button variant="ghost" size="icon-sm" disabled={!!busy} aria-label={"移除 " + doc.title}
                onClick={() => remove(doc)}><Trash2 /></Button>}
            </li>)}</ul>
          </>}
        </section>
        <section className="kb-panel kb-assistant" aria-labelledby="kb-assistant">
          <h2 id="kb-assistant"><img src={xiaozhiLogo} width={28} height={28} alt="" />小智问答</h2>
          <div className="kb-voice"><Mic size={17} /><div>常见工艺问题会自动查库，可直接问小智
            <p>“{voiceExamples.get(query.trim() || examples[0]) ?? "查知识库，" + query.trim()}”</p>
          </div></div>
          <label>
            <span>AI 生成工艺建议</span>
            <input type="checkbox" checked={!!generation} disabled={!!busy || generation === undefined}
              aria-describedby="kb-privacy" onChange={e => {
                const enabled = e.target.checked;
                void run("保存设置", async () => {
                  await labRequest(base + "/options", "PUT", { generation: enabled });
                  setGeneration(enabled);
                });
              }} />
          </label>
          <p className="kb-meta" id="kb-privacy">开启后，自动或手动查库命中时，问题、匹配段落和查询结果会发往已配置的 AI 接口。仅本机查询模式始终离线。</p>
        </section>
      </div>
    </main>
  </div>;
}
