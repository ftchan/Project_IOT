import { Check, ChevronRight, Square, Volume2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "./common";
import type { KokoroVoice, useSpeechPlayback } from "./useSpeechPlayback";
import "./assistant-voice-picker.css";

const voiceGroups = [
  { id: "female", label: "女声" },
  { id: "male", label: "男声" },
] as const;
const sample = "你好，我是产线助手。当前工件视觉质检已完成。";

export function AssistantVoicePicker({ playback, micStarting }: {
  playback: ReturnType<typeof useSpeechPlayback>;
  micStarting: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<KokoroVoice["group"]>("female");
  const [draftId, setDraftId] = useState("");
  const [preview, setPreview] = useState<{ voice: KokoroVoice } | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const checkedInput = useRef<HTMLInputElement>(null);
  const radioName = useId();
  const saved = playback.voice;
  const draft = playback.voices.find(voice => voice.id === draftId) ?? saved;
  const previewing = Boolean(preview && playback.status);

  useEffect(() => {
    if (!playback.status) setPreview(null);
  }, [playback.status]);

  if (!saved || !draft) return null;

  function changeOpen(next: boolean) {
    if (next) {
      if (!saved) return;
      setDraftId(saved.id);
      setGroup(saved.group);
    } else if (previewing) {
      playback.stop();
      setPreview(null);
    }
    setOpen(next);
  }

  function togglePreview() {
    if (previewing) {
      playback.stop();
      setPreview(null);
      return;
    }
    if (!draft || playback.status || micStarting) return;
    const attempt = { voice: draft };
    setPreview(attempt);
    playback.prepareOutput();
    void playback.play(sample, draft.id).then(started => {
      if (!started) setPreview(current => current === attempt ? null : current);
    });
  }

  const groups = voiceGroups
    .map(item => ({ ...item, voices: playback.voices.filter(voice => voice.group === item.id) }))
    .filter(item => item.voices.length);
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button className="assistant-voice-trigger" disabled={Boolean(playback.status)}>
          <span className="assistant-voice-label-text">播报声线</span>
          <span className="assistant-voice-value">{saved.name}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </Button>
      </DialogTrigger>
      <DialogContent className="voice-picker-dialog" overlayClassName="voice-picker-overlay"
        showCloseButton={false} onOpenAutoFocus={event => {
          event.preventDefault();
          const input = checkedInput.current;
          (input ?? title.current)?.focus({ preventScroll: true });
          input?.closest("label")?.scrollIntoView({ block: "nearest" });
        }}>
        <header className="voice-picker-heading">
          <DialogTitle ref={title} tabIndex={-1}>选择播报声线</DialogTitle>
          <DialogDescription className="sr-only">选择一个声线，可先试听，再确认使用。</DialogDescription>
          <DialogClose asChild>
            <Button tone="plain" className="voice-picker-close" aria-label="关闭声线选择"
              icon={<X size={19} aria-hidden="true" />} />
          </DialogClose>
        </header>
        <Tabs className="voice-picker-tabs" value={group}
          onValueChange={value => setGroup(value as KokoroVoice["group"])}>
          <TabsList className="voice-picker-tablist" aria-label="声线分类">
            {groups.map(item => (
              <TabsTrigger key={item.id} value={item.id}>
                {item.label}<span className="voice-picker-count">{item.voices.length}</span>
              </TabsTrigger>
            ))}
          </TabsList>
          {groups.map(item => (
            <TabsContent key={item.id} className="voice-picker-options" value={item.id} tabIndex={-1}>
              <div className="voice-picker-grid" role="radiogroup" aria-label={`普通话${item.label}`}>
                {item.voices.map(voice => (
                  <label className="voice-picker-option" key={voice.id}>
                    <input type="radio" name={radioName} value={voice.id}
                      ref={draft.id === voice.id ? checkedInput : undefined}
                      checked={draft.id === voice.id} onChange={() => setDraftId(voice.id)} />
                    <span>{voice.name}</span>
                    <Check size={16} className="voice-picker-check" aria-hidden="true" />
                  </label>
                ))}
              </div>
            </TabsContent>
          ))}
        </Tabs>
        <footer className="voice-picker-footer">
          {previewing && <p className="voice-picker-preview" role="status">
            {playback.status === "preparing" ? "正在准备试听" : "正在试听"} · {preview?.voice.name}
          </p>}
          {playback.message && <p className="voice-picker-error" role="status">{playback.message}</p>}
          <div className="voice-picker-actions">
            <div className="voice-picker-chosen">
              <small>已选声线</small>
              <strong>{draft.name}</strong>
            </div>
            <Button disabled={!previewing && (Boolean(playback.status) || micStarting)} onClick={togglePreview}
              icon={previewing ? <Square size={15} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}>
              {previewing ? "停止试听" : "试听"}
            </Button>
            <DialogClose asChild>
              <Button tone="accent" onClick={() => playback.select(draft.id)}>使用声线</Button>
            </DialogClose>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
