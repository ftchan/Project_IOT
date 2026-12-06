import { STEPS, type Cycle } from "./types";

export type ReplayStage = { stage: string; label: string; start: number; end: number };

const stageLabels = new Map(STEPS.map(step => [step.id, step.label]));

export function replayStages({ duration, stageTimings, events, frames }: Cycle): ReplayStage[] {
  function validTime(at: number | null | undefined): at is number {
    return at != null && Number.isFinite(at) && at >= 0 && at <= duration;
  }

  const starts = new Map<string, { stage: string; start: number; end: number | null }>();
  const stagesWithTimings = new Set<string>();
  for (const timing of stageTimings ?? []) {
    if (!stageLabels.has(timing.stage) || !validTime(timing.startElapsed)) continue;
    starts.set(`${timing.stage}/${timing.startElapsed}`, {
      stage: timing.stage, start: timing.startElapsed, end: timing.endElapsed,
    });
    stagesWithTimings.add(timing.stage);
  }

  const stagesWithEvents = new Set<string>();
  for (const event of events) {
    if (event.type !== "stage" || !event.stage || !stageLabels.has(event.stage) ||
      stagesWithTimings.has(event.stage) || !validTime(event.at)) continue;
    starts.set(`${event.stage}/${event.at}`, { stage: event.stage, start: event.at, end: null });
    stagesWithEvents.add(event.stage);
  }

  let precedingStage: string | undefined;
  for (const frame of frames) {
    if (precedingStage === frame.stage) continue;
    precedingStage = frame.stage;
    if (!stageLabels.has(frame.stage) || stagesWithTimings.has(frame.stage) ||
      stagesWithEvents.has(frame.stage) || !validTime(frame.elapsed)) continue;
    starts.set(`${frame.stage}/${frame.elapsed}`, { stage: frame.stage, start: frame.elapsed, end: null });
  }

  const ordered = [...starts.values()].sort((a, b) => a.start - b.start);
  return ordered.map(({ stage, start, end }, index) => {
    const boundary = ordered[index + 1]?.start ?? duration;
    return {
      stage,
      label: stageLabels.get(stage) ?? stage,
      start,
      end: validTime(end) && end >= start ? Math.min(end, boundary) : boundary,
    };
  });
}

export function currentReplayStage(stages: readonly ReplayStage[], elapsed: number, duration: number): number {
  for (let index = stages.length - 1; index >= 0; index--) {
    const { start, end } = stages[index];
    if (elapsed >= start && (elapsed < end || elapsed === duration && end === duration)) return index;
  }
  return -1;
}
