import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ReplyBalloon } from "./ReplyBalloon";
import type { CaptionTiming } from "./assistantLan";
import { TurnHeading } from "./TurnHeading";
import { LINE_API, STEPS } from "../sim/types";
import type { AssistantTurn } from "./assistantHistory";
import type { AssistantContext } from "./assistantLink";

// Keep the read-only display independent of microphone, playback and command hooks.
export function ViewerPanel({ context, revision, replyId, timing, bubbleHost }: {
  context: AssistantContext; revision?: number; replyId?: string; timing?: CaptionTiming; bubbleHost?: HTMLElement | null;
}) {
  const { frame, conversationId } = context;
  const [turns, setTurns] = useState<AssistantTurn[]>([]);
  const list = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => { setTurns([]); }, [conversationId]);
  useEffect(() => {
    const controller = new AbortController();
    const query = conversationId ? "?conversationId=" + encodeURIComponent(conversationId) : "";
    async function refresh() {
      try {
        const response = await fetch(LINE_API + "/assistant/history" + query, {
          signal: controller.signal, cache: "no-store",
        });
        if (!response.ok) throw new Error();
        const items: AssistantTurn[] = await response.json();
        if (controller.signal.aborted) return;
        setTurns(items.slice(-20).reverse());
        setError(false);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }
    void refresh();
    return () => controller.abort();
  }, [conversationId, revision]);

  const reply = replyId ? turns.find(turn => turn.id === replyId)?.reply : undefined;
  const bubbleText = reply?.text.trim() || reply?.title || "";
  const latestId = turns[0]?.id;
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [latestId]);

  return <section className="digital-viewer" tabIndex={-1} aria-label="副屏同步查看">
    {bubbleHost && bubbleText && createPortal(
      <ReplyBalloon key={replyId} text={bubbleText} timing={timing?.id === replyId ? timing : undefined} />, bubbleHost)}
    <header>
      <div className="digital-viewer-title">
        <div><span className="ef-eyebrow">// CONVERSATION</span><h2>对话与质检</h2></div>
        <span className="digital-stage-label">{context.replaying ? "回放" : "当前工序"} ／ {
          frame ? STEPS[frame.stageIndex]?.label ?? frame.stage : context.stage || "待机"}</span>
      </div>
      {(context.cycleId || frame?.cycleId) && <p>工件编号　{context.cycleId || frame?.cycleId}</p>}
      {frame?.captures.map(capture => <p key={capture.captureSeq}>
        第 {capture.captureSeq} 次质检 ／ {capture.result} {capture.reason}
      </p>)}
    </header>
    <div className="digital-records" ref={list} tabIndex={0} role="region" aria-label="最近对话，最新在前">
      {error ? <p role="alert">暂时无法读取对话，请重新连接。</p>
        : !turns.length && <p>小智的对话和质检结果将在这里显示。</p>}
      {turns.map((turn, index) => <article key={turn.id} className="assistant-turn digital-turn"
        aria-current={index === 0 || undefined} aria-live={index === 0 ? "polite" : undefined}>
        <TurnHeading turn={turn} latest={index === 0} />
        {turn.source !== "inspection" && <div className="assistant-message is-user">
          <span className="sr-only">提问：</span>
          <p>{turn.text}</p>
        </div>}
        <div className="assistant-message">
          <span className="sr-only">小智：</span>
          {turn.source === "inspection" && <p>{turn.text}</p>}
          {turn.inspection && <img loading="lazy" src={turn.inspection.annotationUrl || turn.inspection.imageUrl}
            alt={turn.inspection.result} />}
          {turn.reply?.title && <h3>{turn.reply.title}</h3>}
          <p>{turn.reply?.text || turn.inspection?.reason || (!turn.reply && "正在思考…")}</p>
        </div>
      </article>)}
    </div>
  </section>;
}
