import { ArrowUpRight, Link2, Monitor, RotateCcw, Unlink2 } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { createReporterStage } from "../scene/ReporterStage";
import { mountXiaozhi } from "../scene/XiaozhiPreview";
import type { Gesture, TimedGesture } from "../scene/xiaozhiGestures";
import { companionName, useAssistantLink } from "./assistantLink";
import { Button } from "./common";
import { ViewerPanel } from "./ViewerPanel";
import { MonitorAssistant } from "./MonitorAssistant";
import "./xiaozhi-reporter.css";

export default function XiaozhiReporter() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const framing = useRef<HTMLDivElement>(null);
  const [bubbleHost, setBubbleHost] = useState<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const model = useRef<ReturnType<typeof mountXiaozhi> | null>(null);
  const previous = useRef<{ gesture: Gesture; cue: { gesture: TimedGesture } | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const link = useAssistantLink("companion", undefined, enabled);
  const [activated, setActivated] = useState(() => navigator.userActivation?.hasBeenActive !== false);
  useEffect(() => {
    if (link.lanStatus.disconnected) setEnabled(false);
  }, [link.lanStatus.disconnected]);
  const viewer = link.lanStatus.viewer;
  const viewing = Boolean(viewer);
  const connected = enabled && link.connected;
  const targeted = Boolean(new URLSearchParams(window.location.hash.split("?")[1]).get("workspace"));
  const status = !link.available ? "无法连接主屏" : !enabled ? "已断开主屏" : connected ? viewer ? "同步查看 · 静音" : link.lan ? "主屏已连接 · 语音副屏" : "主屏已连接" : "正在连接主屏";

  const { sendAvatar, lanStatus: { avatar } } = link;
  const speaking = useRef(false);
  const mirrorGesture = useEffectEvent((gesture: Gesture) => {
    if (connected && !viewing) sendAvatar({ gesture, talking: speaking.current, restart: true });
  });
  const onAvatar = useCallback((gesture: Gesture, talking: boolean, cue: { gesture: TimedGesture } | null) => {
    speaking.current = talking;
    const restart = gesture !== previous.current?.gesture || cue !== previous.current.cue;
    if (restart) {
      model.current?.play(gesture);
      previous.current = { gesture, cue };
    }
    model.current?.setTalking(talking);
    if (!restart || !model.current) sendAvatar({ gesture, talking, restart });
  }, [sendAvatar]);
  const activate = useEffectEvent(() => {
    if (!enabled) setEnabled(true);
    else if (viewing) panel.current?.querySelector<HTMLElement>("section")?.focus();
    else if (!connected) panel.current?.querySelector<HTMLElement>(".digital-pairing h2")?.focus();
    else {
      const history = panel.current?.querySelector<HTMLButtonElement>('.assistant-history-toggle[aria-expanded="true"]');
      const focusInput = () => panel.current?.querySelector<HTMLInputElement>(".assistant-composer input")?.focus();
      if (history) {
        history.click();
        requestAnimationFrame(focusInput);
      } else focusInput();
    }
  });

  useEffect(() => {
    const title = document.title;
    document.title = `${companionName} · 慧眼涂芯 · PCBA 数字孪生系统`;
    try {
      model.current = mountXiaozhi(canvas.current!, {
        standalone: { stage: createReporterStage, framing: framing.current! },
        onActivate: activate,
        onGesture: mirrorGesture,
      });
    } catch (error) {
      console.warn(`${companionName}三维形象不可用`, error);
      setFailed(true);
    }
    return () => {
      model.current?.dispose();
      model.current = null;
      document.title = title;
    };
  }, []);
  useEffect(() => {
    if (connected && !viewing) {
      if (previous.current?.gesture === "idle") {
        model.current?.greet();
      }
      return;
    }
    const gesture = connected && avatar ? avatar.gesture : "idle";
    if (avatar?.restart || previous.current?.gesture !== gesture) model.current?.play(gesture);
    previous.current = { gesture, cue: null };
    model.current?.setTalking(connected && Boolean(avatar?.talking));
  }, [connected, viewing, avatar]);

  return <main className="digital-human">
    <header className="digital-heading">
      <div className="brand">
        <h1>{companionName}</h1>
      </div>
      <div className="digital-link">
        <span role="status" data-connected={connected}><Monitor size={18} aria-hidden />{status}</span>
        {link.lan && <a href="#knowledge?lan" target="_blank" rel="noopener" className="inline-flex items-center gap-1 hover:underline">工艺知识库<ArrowUpRight size={15} /></a>}
        {connected && link.lan && !viewer && !activated && <Button tone="accent" onClick={() => setActivated(true)}>启用声音</Button>}
        {link.available && <Button tone={enabled ? "soft" : "accent"} onClick={() => setEnabled(value => !value)}
          icon={enabled ? <Unlink2 aria-hidden /> : <Link2 aria-hidden />}>
          {enabled ? connected ? "断开连接" : "取消连接" : "重新连接"}
        </Button>}
      </div>
    </header>
    <div className="digital-body">
      <div className="digital-stage">
        {!failed && <canvas ref={canvas} role="button" tabIndex={0}
          aria-label={!enabled ? "点击小智重新连接主屏" : viewer ? "小智同步展示" : connected ? "向小智提问" : "查看连接说明"}
          aria-description="拖动或使用方向键旋转小智，按回车或空格激活" />}
      </div>
      <div className="digital-view">
        <div ref={framing} className="digital-framing">
          <div ref={setBubbleHost} className="digital-bubble-host" />
          {failed && <p role="status">三维形象加载失败。您仍可与小智对话。</p>}
        </div>
        {!failed && <div className="digital-controls">
          <span>{connected && !viewer && "点击小智提问，"}拖动可旋转视角</span>
          <Button tone="plain" icon={<RotateCcw aria-hidden />} onClick={() => model.current?.reset()}>重置视角</Button>
        </div>}
      </div>
      <div className="digital-panel" ref={panel}>
        {connected && viewer ? <ViewerPanel context={viewer} revision={link.lanStatus.revision}
          replyId={link.lanStatus.replyId} timing={link.lanStatus.timing} bubbleHost={bubbleHost} /> : connected ? <MonitorAssistant active visible={false} companion={link} onAvatar={onAvatar} /> :
          <section className="digital-pairing">
            <Monitor className="digital-pairing-icon" aria-hidden />
            {link.lan ? <>
              <h2 tabIndex={-1}>{enabled ? "等待主屏连接" : "已断开主屏"}</h2>
              <p>{enabled ? link.lanStatus.message : "点击「重新连接」即可再次加入。"}</p>
              {!window.isSecureContext && <p>语音输入请用副屏本机入口或 HTTPS。</p>}
            </> : <>
            <h2 tabIndex={-1}>{!link.available ? "请使用支持双屏的浏览器" : !enabled ? "已切回单屏模式" : "等待主屏连接"}</h2>
            <p>{!link.available ? `请在同一浏览器的两个窗口中打开工作台和${companionName}。建议使用 Chrome 或 Edge。`
              : !enabled ? "现在可以在主屏与小智对话。点击「重新连接」即可在此继续提问。"
                : targeted ? `请保持原工作台页面打开。若主屏已关闭，请从工作台顶部重新打开「${companionName}」。`
                  : "请在同一浏览器中打开工作台。连接后，您可以在这里与小智对话，在主屏查看产线和质检照片。"}</p>
            {!targeted && enabled && <a className="button button-accent" href="#monitor" target="_blank" rel="noopener">
              打开工作台 <ArrowUpRight size={18} aria-hidden />
            </a>}
            </>}
          </section>}
      </div>
    </div>
  </main>;
}
