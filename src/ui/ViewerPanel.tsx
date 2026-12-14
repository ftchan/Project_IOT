import { useEffect, useState } from "react";
import { LINE_API, STEPS } from "../sim/types";
import type { AssistantTurn } from "./assistantHistory";
import type { AssistantContext } from "./assistantLink";

// Keep the read-only display independent of microphone, playback and command hooks.
export function ViewerPanel({ context, revision }: { context: AssistantContext; revision?: number }) {
  const { frame, conversationId } = context;
  const [turns, setTurns] = useState<AssistantTurn[]>([]);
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

  return <section tabIndex={-1} className="overflow-y-auto p-6 text-foreground" aria-label="副屏同步查看">
    <p className="text-sm text-muted-foreground">{context.replaying ? "回放" : "当前工序"} · {context.cycleId || frame?.cycleId || "待机"}</p>
    <h2 className="mt-2 text-xl font-semibold">{frame ? STEPS[frame.stageIndex]?.label ?? frame.stage : context.stage || "等待工序"}</h2>
    {frame?.captures.map(capture => <p key={capture.captureSeq} className="mt-2 text-sm">
      第 {capture.captureSeq} 次质检 · {capture.result} {capture.reason}
    </p>)}
    <h3 className="mt-6 mb-2 font-semibold">最近对话与质检</h3>
    {error ? <p role="alert">暂时无法读取对话，请重新连接。</p> : !turns.length && <p>暂无记录</p>}
    {turns.map(turn => <article key={turn.id} className="border-t border-border py-4 break-words">
      <p className="text-sm text-muted-foreground">{turn.text}</p>
      {turn.inspection && <img loading="lazy" className="my-2 w-full rounded-lg"
        src={turn.inspection.annotationUrl || turn.inspection.imageUrl} alt={turn.inspection.result} />}
      <p className="mt-1 whitespace-pre-wrap">{turn.reply?.text || turn.inspection?.reason}</p>
    </article>)}
  </section>;
}
