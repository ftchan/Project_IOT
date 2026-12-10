import { axisLoads, rapidPosition } from "../sim/rapid";
import { formatDuration, STEPS, type Cycle, type Frame } from "../sim/types";
import { RESULT_TEXT } from "./common";

function loadSummary(frame: Frame) {
  const loads = axisLoads(frame);
  if (!loads?.length) return "当前帧缺少轴负载数据。";
  const peak = Math.max(...loads);
  return `J${loads.indexOf(peak) + 1} 负载最高（${peak}%${frame.source === "simulation" ? "，估算" : ""}）。`;
}

function traceContext(frame: Frame) {
  return [frame.cycleId, STEPS[frame.stageIndex]?.label ?? frame.stage].filter(Boolean).join(" · ");
}

export function TraceDiagnosisSummary({ frame }: { frame: Frame | null }) {
  return <section className="trace-diagnosis">
    <div className="trace-section-heading">
      <span className="ef-eyebrow slash" lang="en" aria-hidden="true">DIAGNOSIS</span>
      <h2>作业诊断</h2>
    </div>
    <p className="trace-muted">{frame ? traceContext(frame) : "等待所选工序的数据"}</p>
    {frame && <p className="diagnosis-summary">{loadSummary(frame)}</p>}
  </section>;
}

function diagnose(question: string, frame: Frame, samples: readonly Frame[], cycle?: Cycle) {
  const axis = question.match(/(?:j\s*([1-6])|([1-6])\s*轴)/i);
  if (axis) {
    const number = Number(axis[1] ?? axis[2]);
    const load = axisLoads(frame)?.[number - 1];
    return `J${number} 角度 ${frame.abb.joints[number - 1].toFixed(1)}°，${load === undefined ? "暂无负载读数" : `负载 ${load}%${frame.source === "simulation" ? "（估算）" : ""}`}。`;
  }
  if (/负载|过载|力矩|load|torque/i.test(question)) return loadSummary(frame);
  if (/程序|行号|指令|rapid/i.test(question)) {
    const { line, statement } = rapidPosition(frame);
    return line === undefined ? `当前程序 ${frame.abb.program}，暂无控制器行号。`
      : `${frame.abb.program} 第 ${line} 行${statement ? `，${statement}` : ""}${frame.source === "simulation" ? "（程序示例）" : ""}。`;
  }
  if (/质检|胶|断点|证据|ok|ng/i.test(question)) {
    const shot = (cycle?.captures ?? frame.captures).find(item =>
      item.captureSeq === 2 && (!cycle?.decisionInspectionId || item.sessionId === cycle.decisionInspectionId));
    return shot ? `红胶复检${RESULT_TEXT[shot.result]}。${shot.reason}` : "这个工件还没有红胶复检记录。";
  }
  if (/轨迹|点云|采样|位置|tcp/i.test(question)) {
    const first = samples[0];
    const last = samples.at(-1);
    if (!first || !last) return "所选工序暂无 TCP 采样。";
    const position = last.abb.tcpM.map(value => (value * 1000).toFixed(1)).join(" / ");
    return `工序内有 ${samples.length} 帧。末帧 TCP 的 X / Y / Z 为 ${position} mm。`;
  }
  if (/工序|时间|耗时|进度|当前|状态|概况/.test(question)) {
    return `工件 ${frame.cycleId} · ${STEPS[frame.stageIndex]?.label ?? frame.stage}。作业已进行 ${formatDuration(frame.elapsed)}，${loadSummary(frame)}`;
  }
  return "可以查询所选工序的轴角度和负载、RAPID 行号、TCP 轨迹或红胶复检，例如「J2 负载是多少？」。";
}

export function answerTraceQuestion(question: string, frame: Frame | null, samples: readonly Frame[], cycle?: Cycle) {
  return frame
    ? { title: traceContext(frame), text: diagnose(question, frame, samples, cycle) }
    : { text: "所选工序暂无数据。" };
}
