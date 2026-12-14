import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CaptionTiming } from "./assistantLan";

const graphemes = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh-CN", { granularity: "grapheme" }) : undefined;

// Keep offsets in the original text so changing screen width cannot drop or repeat a page.
export function pageLength(text: string, fits: (s: string) => boolean) {
  const ends: number[] = [];
  let offset = 0;
  for (const part of graphemes?.segment(text) ?? text) {
    offset += typeof part === "string" ? part.length : part.segment.length;
    ends.push(offset);
    if (ends.length === 160) break;
  }
  let low = 0, high = ends.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(text.slice(0, ends[mid - 1]))) low = mid;
    else high = mid - 1;
  }
  const limit = ends[Math.max(0, low - 1)] ?? 0;
  if (limit === text.length) return limit;
  const candidate = text.slice(0, limit);
  for (const pattern of [/[。！？!?；;\n]+[”’」】）)]*|\.(?=\s)/gu, /[，、,：:]|\s+/gu]) {
    const last = Array.from(candidate.matchAll(pattern)).at(-1);
    if (last && last.index + last[0].length >= limit * .45) return last.index + last[0].length;
  }
  return limit;
}

export function ReplyBalloon({ text, timing }: { text: string; timing?: CaptionTiming }) {
  const measure = useRef<HTMLParagraphElement>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  useLayoutEffect(() => {
    const node = measure.current;
    if (!node) return;
    const layout = () => {
      const style = getComputedStyle(node);
      const height = parseFloat(style.lineHeight) * Number(style.getPropertyValue("--caption-lines"));
      const length = pageLength(text.slice(start), candidate => {
        node.textContent = candidate;
        return !height || node.offsetHeight <= height + 1;
      });
      setEnd(start + length);
    };
    layout();
    const observer = new ResizeObserver(layout);
    observer.observe(node.parentElement!);
    return () => observer.disconnect();
  }, [start, text]);

  useEffect(() => {
    if (end <= start) return;
    const final = end === text.length;
    let delay = (end - start) * 240;
    if (timing) {
      const length = timing.length || text.length;
      const progress = (end - timing.offset) / length;
      const elapsed = performance.now() - timing.receivedAt;
      delay = progress <= 1 ? progress * timing.ms - elapsed
        : Math.max(0, timing.ms - elapsed) + (end - timing.offset - length) * 240;
    }
    // A new phrase can arrive before a slow history fetch. Still show every page.
    const minimum = final ? (start === 0 ? 6500 : 3200) : 1300;
    const timer = window.setTimeout(() => setStart(end), Math.max(minimum, delay));
    return () => window.clearTimeout(timer);
  }, [start, end, timing, text]);

  if (start >= text.length) return null;
  return <>
    <div className="digital-reply-bubble digital-reply-measure" aria-hidden="true"><p ref={measure} /></div>
    <div className="digital-reply-bubble digital-reply-page" aria-hidden="true" key={start}>
      <p>{text.slice(start, end)}</p>
    </div>
  </>;
}
