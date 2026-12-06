import { Download, Pencil, Plus, Square, Volume2, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button, Notice, Panel } from "./common";
import { defaultPlayback, loadRuleAnswer, replyApi, replyError, ruleUrl, type AISettings, type PlaybackSettings, type ReplyConfig,
  type ReplyRule, type RuleDraft, type SpeechEngine } from "./speechReplies";
import { useSpeechPlayback, type KokoroVoice } from "./useSpeechPlayback";
import "./speech-replies.css";

type EditedRule = RuleDraft & { id?: string; revision?: string };
const emptyRule = (voice: string): EditedRule => ({
  keyword: "", match: "exact", mode: "fixed", text: "", voice, enabled: true,
});
const staySilent = async () => true;
const noResume = () => {};

async function sendSettings(path: string, method: string, body: object, failure: string) {
  const response = await fetch(replyApi + path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) throw await replyError(response, failure);
  return response;
}

function PlaybackForm({ settings, busy, onSave }: {
  settings: PlaybackSettings;
  busy: boolean;
  onSave(values: PlaybackSettings): void;
}) {
  const [speed, setSpeed] = useState(String(settings.speed));
  const [autoPlay, setAutoPlay] = useState(settings.autoPlay);
  const [engine, setEngine] = useState(settings.engine);
  return <Panel className="speech-settings-panel">
    <form className="speech-settings-form" onSubmit={event => {
      event.preventDefault();
      onSave({ speed: Number(speed), autoPlay, engine });
    }}>
      <div className="speech-settings-heading">
        <h2>语音播报</h2>
        <p>合成、试听和下载的 WAV 都使用保存的倍速。</p>
      </div>
      <div className="speech-settings-field">
        <Label htmlFor="speech-playback-engine">语音引擎</Label>
        <Select value={engine} disabled={busy} onValueChange={value => setEngine(value as SpeechEngine)}>
          <SelectTrigger id="speech-playback-engine" className="w-full" aria-describedby="speech-engine-help">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="backend">后端模型（Kokoro）</SelectItem>
            <SelectItem value="system">系统语音</SelectItem>
          </SelectContent>
        </Select>
        <small className="speech-settings-note" id="speech-engine-help">{engine === "system"
          ? "DeepSeek 流式显示正文，自动播报按完整句子开始。"
          : "DeepSeek 的正文和后端合成的语音一起返回。"}拍照质检播报也使用此引擎。</small>
      </div>
      <div className="speech-settings-field">
        <Label htmlFor="speech-playback-speed">语音倍速（×）</Label>
        <Input id="speech-playback-speed" type="number" inputMode="decimal" min={0.5} max={2} step="any" required
          value={speed} onChange={event => setSpeed(event.target.value)} disabled={busy} />
      </div>
      <div className="speech-settings-field">
        <label className="speech-settings-check">
          <input type="checkbox" checked={autoPlay === true} disabled={busy} aria-describedby="speech-auto-play-help"
            onChange={event => setAutoPlay(event.target.checked)} />
          回复播放语音
        </label>
        <small className="speech-settings-note" id="speech-auto-play-help">开启后，产线助手会自动播报每条回复。</small>
      </div>
      <div className="speech-settings-actions">
        <Button type="submit" disabled={busy}>保存播报设置</Button>
      </div>
    </form>
  </Panel>;
}

function AIForm({ settings, busy, onSave }: {
  settings: AISettings;
  busy: boolean;
  onSave(values: { apiUrl: string; model: string; apiKey?: string }): Promise<boolean>;
}) {
  const [apiUrl, setApiUrl] = useState(settings.apiUrl);
  const [model, setModel] = useState(settings.model);
  const [key, setKey] = useState("");
  const [clear, setClear] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await onSave({ apiUrl, model, apiKey: clear ? "" : key.trim() || undefined })) {
      setKey("");
      setClear(false);
    }
  }
  return <Panel className="speech-settings-panel">
    <form className="speech-settings-form" onSubmit={submit}>
      <div className="speech-settings-heading">
        <h2>AI 接口</h2>
        <p>作业问答会向此接口发送问题和本机查询结果，并读取 JSON 回复。</p>
      </div>
      <div className="speech-settings-field">
        <Label htmlFor="speech-ai-url">API 地址</Label>
        <Input id="speech-ai-url" type="url" maxLength={2048} placeholder="https://api.deepseek.com"
          value={apiUrl} onChange={event => setApiUrl(event.target.value)} disabled={busy} spellCheck={false} />
      </div>
      <div className="speech-settings-field">
        <Label htmlFor="speech-ai-model">模型名称</Label>
        <Input id="speech-ai-model" maxLength={256} placeholder="例如 deepseek-flash"
          value={model} onChange={event => setModel(event.target.value)} disabled={busy} spellCheck={false} />
      </div>
      <div className="speech-settings-field">
        <Label htmlFor="speech-ai-key">API Key</Label>
        <Input id="speech-ai-key" type="password" maxLength={4096} autoComplete="new-password"
          placeholder={settings.hasApiKey ? "已保存，留空保留当前地址的密钥" : "无需认证的接口可留空"}
          value={key} onChange={event => setKey(event.target.value)} disabled={busy || clear} />
        {settings.hasApiKey && <label className="speech-settings-check">
          <input type="checkbox" checked={clear} onChange={event => setClear(event.target.checked)} disabled={busy} />
          保存时清除 API Key
        </label>}
      </div>
      <div className="speech-settings-actions">
        <Button type="submit" disabled={busy}>保存 AI 配置</Button>
      </div>
    </form>
  </Panel>;
}

function RuleForm({ draft, voices, busy, problem, onChange, onSave, onCancel }: {
  draft: EditedRule;
  voices: KokoroVoice[];
  busy: boolean;
  problem?: string;
  onChange(draft: EditedRule): void;
  onSave(): void;
  onCancel(): void;
}) {
  const keyword = useRef<HTMLInputElement>(null);
  const prefix = useId();
  const editing = Boolean(draft.id);
  const fixed = draft.mode === "fixed";
  const contains = draft.match === "contains";
  useEffect(() => { if (!editing) keyword.current?.focus(); }, [editing]);
  const change = (fields: Partial<EditedRule>) => onChange({ ...draft, ...fields });
  return <form className="speech-settings-form speech-rule-form" aria-busy={busy}
    onSubmit={event => { event.preventDefault(); onSave(); }}>
    <div className="speech-rule-form-fields">
      <div className="speech-rule-field-grid">
        <div className="speech-settings-field">
          <Label htmlFor={prefix + "-match"}>匹配方式</Label>
          <Select value={draft.match} disabled={busy}
            onValueChange={value => change({ match: value as RuleDraft["match"] })}>
            <SelectTrigger id={prefix + "-match"}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="exact">整句匹配</SelectItem>
              <SelectItem value="contains">包含关键词</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="speech-settings-field">
          <Label htmlFor={prefix + "-keyword"}>{contains ? "要匹配的关键词（字）" : "要匹配的整句"}</Label>
          <Input id={prefix + "-keyword"} ref={keyword} required maxLength={80}
            placeholder={contains ? "例如「质检」或「智」" : "例如「你好小智」"}
            value={draft.keyword} onChange={event => change({ keyword: event.target.value })} disabled={busy} />
        </div>
        <div className="speech-settings-field">
          <Label htmlFor={prefix + "-mode"}>回复方式</Label>
          <Select value={draft.mode} disabled={busy}
            onValueChange={value => change({ mode: value as RuleDraft["mode"], text: "" })}>
            <SelectTrigger id={prefix + "-mode"}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="fixed">固定回复</SelectItem>
              <SelectItem value="ai">AI 回复</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="speech-settings-field">
          <Label htmlFor={prefix + "-voice"}>播报音色</Label>
          <Select value={voices.length ? draft.voice : ""} disabled={busy || !voices.length}
            onValueChange={value => change({ voice: value })}>
            <SelectTrigger id={prefix + "-voice"}><SelectValue placeholder="默认音色" /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel>普通话女声</SelectLabel>
                {voices.filter(voice => voice.group === "female").map(voice => (
                  <SelectItem key={voice.id} value={voice.id}>{voice.name}</SelectItem>
                ))}
              </SelectGroup>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>普通话男声</SelectLabel>
                {voices.filter(voice => voice.group === "male").map(voice => (
                  <SelectItem key={voice.id} value={voice.id}>{voice.name}</SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="speech-settings-field">
        <Label htmlFor={prefix + "-text"}>{fixed ? "固定回复文本" : "AI 提示词（可选）"}</Label>
        <textarea id={prefix + "-text"} className="speech-settings-textarea" rows={3} maxLength={600} required={fixed}
          placeholder={fixed ? "例如 已打开质检历史，请选择要查看的工件。" : "例如 请用一句话解释用户提到的质检术语。"}
          value={draft.text} onChange={event => change({ text: event.target.value })} disabled={busy} />
      </div>
    </div>
    <div className="speech-rule-form-footer">
      {problem && <Notice>{problem}</Notice>}
      <div className="speech-rule-form-bottom">
        <label className="speech-settings-check">
          <input type="checkbox" checked={draft.enabled} onChange={event => change({ enabled: event.target.checked })} disabled={busy} />
          启用规则
        </label>
        <div className="speech-settings-actions">
          <Button tone="plain" onClick={onCancel} disabled={busy}>取消</Button>
          <Button type="submit" tone="accent" disabled={busy}>
            {busy ? "保存中…" : editing ? "保存修改" : fixed ? "保存并生成 WAV" : "保存规则"}
          </Button>
        </div>
      </div>
    </div>
  </form>;
}

export default function SpeechReplyWorkbench() {
  const [config, setConfig] = useState<ReplyConfig | null>(null);
  const [draft, setDraft] = useState<EditedRule | null>(null);
  const [editDraft, setEditDraft] = useState<EditedRule | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ReplyRule | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, retry] = useState(0);
  const [previewId, setPreviewId] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewRequest = useRef<AbortController>(null);
  const inFlight = useRef(false);
  const editTrigger = useRef<HTMLButtonElement>(null);
  const editTitle = useRef<HTMLHeadingElement>(null);
  const playback = useSpeechPlayback(staySilent, noResume, true);
  const previewActive = previewLoading || Boolean(playback.status);
  const playbackMessage = playback.message || (config?.playback.engine !== "system" && playback.catalogProblem);

  useEffect(() => () => previewRequest.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    fetch(replyApi, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw await replyError(response, "无法读取语音回复配置。");
      const config: ReplyConfig = await response.json();
      if (!controller.signal.aborted) setConfig(config);
    }).catch((error: Error) => { if (!controller.signal.aborted) setProblem(error.message); });
    return () => controller.abort();
  }, [attempt]);

  async function run(operation: () => Promise<void>) {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      await operation();
      return true;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "无法保存语音回复配置。");
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function saveRule(rule: EditedRule) {
    void run(async () => {
      const response = await sendSettings(rule.id ? "/rules/" + rule.id : "/rules", rule.id ? "PUT" : "POST", rule, "无法保存回复规则。");
      const saved: ReplyRule = await response.json();
      setConfig(current => current && { ...current, rules: rule.id
        ? current.rules.map(entry => entry.id === saved.id ? saved : entry)
        : [...current.rules, saved] });
      if (rule.id) setEditOpen(false);
      else setDraft(null);
      setNotice(saved.mode === "fixed" ? "规则已保存，WAV 已生成。" : "AI 回复规则已保存。");
    });
  }

  function saveAI(values: { apiUrl: string; model: string; apiKey?: string }) {
    return run(async () => {
      const response = await sendSettings("/ai", "PUT", values, "无法保存 AI 配置。");
      const saved: AISettings = await response.json();
      setConfig(current => current && { ...current, ai: saved });
      setNotice("AI 配置已保存。");
    });
  }

  function savePlayback(values: PlaybackSettings) {
    void run(async () => {
      const response = await sendSettings("/playback", "PUT", values, "无法保存播报设置。");
      const saved: PlaybackSettings = await response.json();
      setConfig(current => current && { ...current, playback: saved });
      setNotice("播报设置已保存。");
    });
  }

  function remove(rule: ReplyRule) {
    void run(async () => {
      const response = await fetch(ruleUrl(rule) + "?revision=" + encodeURIComponent(rule.revision), { method: "DELETE" });
      if (!response.ok) throw await replyError(response, "无法删除回复规则。");
      setConfig(current => current && { ...current, rules: current.rules.filter(entry => entry.id !== rule.id) });
      setPendingDelete(null);
      setNotice("规则已删除。");
    });
  }

  async function preview(rule: ReplyRule) {
    if (previewRequest.current || playback.status) {
      previewRequest.current?.abort();
      playback.stop();
      return;
    }
    setPreviewId(rule.id);
    const { engine, speed } = config?.playback ?? defaultPlayback;
    if (engine === "backend") {
      playback.prepareOutput();
      void playback.playRule(rule, rule.keyword, true);
      return;
    }
    if (rule.mode === "fixed") {
      playback.enqueueSystem(rule.text, speed);
      return;
    }

    const controller = new AbortController();
    previewRequest.current = controller;
    setPreviewLoading(true);
    setProblem("");
    const speech = playback.streamSystem(speed);
    controller.signal.addEventListener("abort", speech.cancel, { once: true });
    let received = 0;
    try {
      const answer = await loadRuleAnswer(rule, rule.keyword, controller.signal, {
        engine, preview: true, onDelta: text => {
          received += text.length;
          speech.append(text);
        },
      });
      controller.signal.throwIfAborted();
      speech.finish(answer.text.slice(received));
    } catch (error) {
      speech.cancel();
      if (!controller.signal.aborted) setProblem(error instanceof Error ? error.message : "无法测试 AI 回复。");
    } finally {
      previewRequest.current = null;
      setPreviewLoading(false);
    }
  }

  function closeEdit() {
    if (inFlight.current) return;
    setEditOpen(false);
    setProblem("");
  }

  return <section className="speech-workbench vision-workbench" aria-labelledby="speech-workbench-heading">
    <header className="vision-title">
      <div className="vision-title-copy">
        <h1 id="speech-workbench-heading">语音回复</h1>
        <p className="developer-page-desc">为手动输入和语音转写设置回复。整句匹配优先，其次匹配最长的关键词。</p>
      </div>
    </header>
    {problem && !editOpen && !pendingDelete && <Notice>{problem}</Notice>}
    {notice && <p className="speech-feedback-banner" role="status">{notice}</p>}
    {!config && (problem
      ? <div><Button onClick={() => { setProblem(""); retry(value => value + 1); }}>重新加载</Button></div>
      : <p className="speech-settings-note" role="status">正在读取语音回复配置…</p>)}
    {config && <div className="speech-settings-grid">
      <div className="speech-settings-column">
        <Panel className="speech-settings-panel">
          <div className="speech-rule-heading">
            <h2>关键词规则</h2>
            <Button tone="accent" icon={<Plus size={16} />} disabled={busy}
              onClick={() => setDraft(emptyRule(playback.voice?.id ?? "3"))}>新建规则</Button>
          </div>
          {!config.rules.length ? <p className="speech-settings-note">还没有规则。先新增一个关键词，再选择固定回复或 AI 回复。</p> :
            <ul className="speech-rule-list" aria-label="已保存的规则">
              {config.rules.map(rule => {
                const playing = previewActive && previewId === rule.id;
                const fixed = rule.mode === "fixed";
                const voiceName = playback.voices.find(voice => voice.id === rule.voice)?.name;
                const titleId = "speech-rule-" + rule.id;
                return <li key={rule.id} className="speech-rule">
                  <div className="speech-rule-summary">
                    <div className="speech-rule-details">
                      <h3 id={titleId}>{rule.keyword}</h3>
                      <p className="speech-rule-meta">
                        <strong>{fixed ? "固定回复" : "AI 回复"}</strong>
                        <span>{rule.match === "exact" ? "整句匹配" : "包含关键词"}</span>
                        {voiceName && <span>{voiceName}</span>}
                      </p>
                    </div>
                    <span className="speech-rule-state" data-enabled={rule.enabled}>{rule.enabled ? "已启用" : "已停用"}</span>
                  </div>
                  {fixed && <p className="speech-rule-text">{rule.text}</p>}
                  <div className="speech-rule-controls">
                    <div className="speech-settings-actions speech-rule-audio">
                      <Button tone="plain" icon={playing ? <Square size={15} /> : <Volume2 size={15} />}
                        disabled={busy || (previewActive && !playing)} onClick={() => void preview(rule)}>
                        {playing ? "停止" : fixed ? "试听" : "测试 AI"}
                      </Button>
                      {fixed && rule.audioReady && <a className="speech-download" download={rule.keyword + ".wav"}
                        aria-label={`下载「${rule.keyword}」的 WAV`} href={ruleUrl(rule) + "/audio?revision=" + encodeURIComponent(rule.revision)}>
                        <Download size={15} aria-hidden="true" /> WAV
                      </a>}
                    </div>
                    <div className="speech-settings-actions speech-rule-manage">
                      <Button icon={<Pencil size={15} />} disabled={busy} aria-haspopup="dialog" aria-describedby={titleId}
                        onClick={event => {
                          editTrigger.current = event.currentTarget;
                          setProblem("");
                          setEditDraft(rule);
                          setEditOpen(true);
                        }}>编辑</Button>
                      <Button tone="plain" className="speech-rule-delete" disabled={busy || playing}
                        onClick={() => setPendingDelete(rule)}>删除</Button>
                    </div>
                  </div>
                  {playing && <p className="speech-settings-note" role="status">
                    {playback.status === "playing" ? "正在播放回复…"
                      : previewLoading ? "正在生成 AI 回复…" : "正在准备回复音频…"}
                  </p>}
                </li>;
              })}
            </ul>}
          {playbackMessage && <Notice>{playbackMessage}</Notice>}
        </Panel>
        {draft && <Panel className="speech-settings-panel">
          <h2 className="speech-rule-create-title">新建回复规则</h2>
          <RuleForm draft={draft} voices={playback.voices} busy={busy}
            onChange={setDraft} onCancel={() => setDraft(null)} onSave={() => saveRule(draft)} />
        </Panel>}
      </div>
      <div className="speech-settings-column">
        <PlaybackForm settings={config.playback ?? defaultPlayback} busy={busy} onSave={savePlayback} />
        <AIForm key={JSON.stringify(config.ai)} settings={config.ai} busy={busy} onSave={saveAI} />
      </div>
    </div>}
    <Dialog open={editOpen} onOpenChange={open => { if (!open) closeEdit(); }}>
      <DialogContent className="speech-rule-editor" overlayClassName="speech-rule-editor-overlay"
        showCloseButton={false} aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault();
          editTitle.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          editTrigger.current?.focus({ preventScroll: true });
        }}>
        <header className="speech-rule-editor-heading">
          <DialogTitle ref={editTitle} tabIndex={-1}>编辑回复规则</DialogTitle>
          <DialogClose asChild>
            <Button tone="plain" className="speech-rule-editor-close" disabled={busy} aria-label="关闭编辑"
              icon={<X size={19} aria-hidden="true" />} />
          </DialogClose>
        </header>
        {editDraft && <RuleForm draft={editDraft} voices={playback.voices} busy={busy} problem={problem}
          onChange={value => {
            setEditDraft(value);
            setProblem("");
          }} onCancel={closeEdit} onSave={() => saveRule(editDraft)} />}
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(pendingDelete)} onOpenChange={open => { if (!open && !busy) setPendingDelete(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>删除回复规则</DialogTitle>
          <DialogDescription>删除「{pendingDelete?.keyword}」的规则及其生成的音频文件。</DialogDescription>
        </DialogHeader>
        {problem && <p role="alert">{problem}</p>}
        <DialogFooter>
          <Button onClick={() => setPendingDelete(null)} disabled={busy}>取消</Button>
          <Button tone="accent" onClick={() => { if (pendingDelete) remove(pendingDelete); }} disabled={busy}>删除规则</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>;
}
