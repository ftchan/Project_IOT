import type { AssistantTurn } from "./assistantHistory";

const clock = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hourCycle: "h23", timeZone: "Asia/Shanghai" });

export function TurnHeading({ turn, latest }: { turn: AssistantTurn; latest: boolean }) {
  return <div className="digital-turn-heading">
    {latest && <strong>最新</strong>}
    <span>{turn.source === "inspection" ? "质检播报" : turn.source === "voice" ? "语音提问" : "文字提问"}</span>
    <time dateTime={new Date(turn.sentAt).toISOString()}>{clock.format(turn.sentAt)}</time>
  </div>;
}
