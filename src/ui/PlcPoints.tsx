import { useMemo, useSyncExternalStore } from "react";
import { isRobotIoAddress, KEY_ROBOT_IO_ROWS, lookupRobotIo } from "../blueprint/plcMemoryMap";
import { PLC_PLAN_INPUT, WORK_PLAN_OUTPUT, type Operation } from "../scene/document";
import { STEPS, type PlcBits } from "../sim/types";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { abbCtrlStateInfo, abbOpModeInfo } from "./common";

type Point = {
  address: string;
  key?: string;
  issue?: "未配置" | "格式错误" | "重复引用";
};

const stepById = new Map(STEPS.map(step => [step.id, step]));

function configuredPoint(address: string, format: RegExp): Point {
  if (!address) return { address, issue: "未配置" };
  if (!format.test(address)) return { address, issue: "格式错误" };
  if (isRobotIoAddress(address)) return { address, key: address };
  const [byte, bit] = address.slice(1).split(".");
  return { address, key: address[0] + Number(byte) + "." + bit };
}

function inspectPlan(plan: readonly Operation[]) {
  const references = new Map<string, number>();
  const rows = plan.map(({ stage, input, output }) => ({
    stage,
    input: configuredPoint(input, PLC_PLAN_INPUT),
    output: configuredPoint(output, WORK_PLAN_OUTPUT),
  }));
  const points = rows.flatMap(({ input, output }) => [input, output]);
  for (const { key } of points) {
    if (key) references.set(key, (references.get(key) ?? 0) + 1);
  }
  for (const point of points) {
    if (point.key && (references.get(point.key) ?? 0) > 1) point.issue = "重复引用";
  }
  return { rows, issues: points.filter(point => point.issue).length };
}

function pointValue(point: Point, io?: PlcBits | null): 0 | 1 | undefined {
  if (point.issue || !point.key) return;
  const value = io?.[point.key] ?? io?.[point.address];
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
}

function PointCell({ point, value }: { point: Point; value?: 0 | 1 }) {
  return <td>
    <div className="plc-cell-stack">
      {point.address && <div className="plc-point">
        <code title={point.address}>{point.address}</code>
        {!point.issue && <span className="plc-bit" data-high={value === 1}
          title={value === undefined ? "暂无点位读数" : "当前值 " + value}>{value ?? "—"}</span>}
      </div>}
      {point.issue && <span className="plc-point-issue">{point.issue}</span>}
    </div>
  </td>;
}

export function PlcPoints({ plan, feed, paused }: {
  plan: readonly Operation[] | null;
  feed: TelemetryFeed;
  paused: boolean;
}) {
  const { rows, issues } = useMemo(() => inspectPlan(paused ? [] : plan ?? []), [plan, paused]);
  const getReadings = useMemo(() => {
    let readings: {
      source: string;
      values: (0 | 1 | undefined)[];
      liveTotal: number;
      liveHigh: number;
    } | undefined;
    return () => {
      const connection = feed.getConnection();
      const snapshot = connection === "online" ? feed.getSnapshot() : null;
      const plcIO = snapshot?.plcIO;
      const source = connection === "offline" ? "遥测离线"
        : snapshot ? (plcIO ? "真机遥测" : "真机点位未上报") : "等待遥测";
      const values = rows.flatMap(({ input, output }) =>
        [pointValue(input, plcIO),
          pointValue(output, isRobotIoAddress(output.address) ? snapshot?.robotIO : plcIO)]);
      const liveTotal = plcIO ? Object.keys(plcIO).length : 0;
      const liveHigh = plcIO ? Object.values(plcIO).filter(Boolean).length : 0;
      if (
        readings?.source === source &&
        readings.liveTotal === liveTotal &&
        readings.liveHigh === liveHigh &&
        values.every((value, index) => value === readings?.values[index])
      ) return readings;
      readings = { source, values, liveTotal, liveHigh };
      return readings;
    };
  }, [feed, rows]);
  const { source, values, liveTotal, liveHigh } = useSyncExternalStore(feed.subscribe, getReadings);

  return <section className="plc-io" aria-label="PLC I/O 点位检测">
    <header className="plc-io-heading">
      <h3>PLC I/O 检测</h3>
      <span className="plc-io-source" data-live={!paused && source === "真机遥测"}>{paused ? "校验已暂停" : source}</span>
    </header>
    {paused ? (
      <p className="plc-io-empty">当前处于 I/O 调试模式，PLC 蓝图点位自动校验已暂停。</p>
    ) : rows.length ? <>
      <div className="plc-io-scroll" tabIndex={0} role="region" aria-label="PLC I/O 点位表">
        <table>
          <caption className="sr-only">工序的 PLC 与机器人 I/O 点位</caption>
          <thead>
            <tr>
              <th scope="col">工序</th>
              <th scope="col">I / M 输入</th>
              <th scope="col">Q / DO 输出</th>
            </tr>
          </thead>
          <tbody>{rows.map(({ stage, input, output }, index) => <tr key={stage}>
            <th scope="row" title={stepById.get(stage)?.label ?? stage}>{stepById.get(stage)?.label ?? stage}</th>
            <PointCell point={input} value={values[index * 2]} />
            <PointCell point={output} value={values[index * 2 + 1]} />
          </tr>)}</tbody>
        </table>
      </div>
      <footer className="plc-io-footer" data-issues={issues > 0}>
        <span>{issues ? `${issues} 项点位需核对` : `${rows.length * 2} 个 I/O 点位格式通过`}</span>
        {liveTotal > 0 && (
          <span className="plc-io-footer-meta ef-field">共 {liveTotal} 路 │ 高 {liveHigh}</span>
        )}
      </footer>
    </> : (
      <p className="plc-io-empty">{plan === null ? "正在读取作业蓝图…" : "作业蓝图未配置工序点位。"}</p>
    )}
  </section>;
}

function robotBitValue(address: string, io?: PlcBits | null): 0 | 1 | undefined {
  const value = io?.[address];
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
}

export function RobotIoPoints({ feed }: { feed: TelemetryFeed }) {
  const getReadings = useMemo(() => {
    let readings: {
      source: string;
      values: (0 | 1 | undefined)[];
      count: number;
      signalCount: number;
      highCount: number;
      modeText: string;
    } | undefined;
    return () => {
      const connection = feed.getConnection();
      const snapshot = connection === "online" ? feed.getSnapshot() : null;
      const robotIO = snapshot?.robotIO;
      const abbLive = snapshot?.abbLive;
      const source = connection === "offline" ? "遥测离线"
        : snapshot ? (abbLive || robotIO ? "真机遥测" : "机器人 I/O 未上报") : "等待遥测";
      const signalMap = new Map<string, number>();
      if (abbLive?.signals) {
        for (const sig of abbLive.signals) {
          const point = lookupRobotIo(sig.name);
          if (point?.area === sig.type) signalMap.set(point.address, sig.value ? 1 : 0);
        }
      }
      const values = KEY_ROBOT_IO_ROWS.flatMap(row => [
        robotBitValue(row.di, robotIO) ?? (signalMap.has(row.di) ? (signalMap.get(row.di) as 0 | 1) : undefined),
        robotBitValue(row.do, robotIO) ?? (signalMap.has(row.do) ? (signalMap.get(row.do) as 0 | 1) : undefined),
      ]);
      const count = robotIO ? Object.keys(robotIO).length : 0;
      const signalCount = abbLive?.signals?.length ?? count;
      const highCount = abbLive?.signals
        ? abbLive.signals.filter(sig => Boolean(sig.value)).length
        : robotIO ? Object.values(robotIO).filter(Boolean).length : 0;
      const modeText = abbLive
        ? `${abbOpModeInfo(abbLive.opMode).label} │ ${abbCtrlStateInfo(abbLive.ctrlState).label}`
        : "";
      if (
        readings?.source === source &&
        readings.count === count &&
        readings.signalCount === signalCount &&
        readings.highCount === highCount &&
        readings.modeText === modeText &&
        values.every((value, index) => value === readings?.values[index])
      ) return readings;
      readings = { source, values, count, signalCount, highCount, modeText };
      return readings;
    };
  }, [feed]);
  const { source, values, signalCount, highCount, modeText } = useSyncExternalStore(feed.subscribe, getReadings);

  return <section className="plc-io robot-io" aria-label="机器人 I/O 检测">
    <header className="plc-io-heading">
      <h3>机器人 I/O 检测</h3>
      <span className="plc-io-source" data-live={source === "真机遥测"}>{source}</span>
    </header>
    {modeText && <div className="robot-io-mode ef-field">{modeText}</div>}
    <div className="plc-io-scroll" tabIndex={0} role="region" aria-label="机器人 I/O 点位表">
      <table>
        <caption className="sr-only">DSQC652 机器人输入与输出信号</caption>
        <thead>
          <tr>
            <th scope="col">功能</th>
            <th scope="col">DI 输入</th>
            <th scope="col">DO 输出</th>
          </tr>
        </thead>
        <tbody>{KEY_ROBOT_IO_ROWS.map((row, index) => {
          const diVal = values[index * 2];
          const doVal = values[index * 2 + 1];
          return <tr key={row.label}>
            <th scope="row" title={row.label}>{row.label}</th>
            <td>
              <div className="plc-point">
                <code title={row.di}>{row.di}</code>
                <span className="plc-bit" data-high={diVal === 1}
                  title={diVal === undefined ? "暂无读数" : "当前值 " + diVal}>{diVal ?? "—"}</span>
              </div>
            </td>
            <td>
              <div className="plc-point">
                <code title={row.do}>{row.do}</code>
                <span className="plc-bit" data-high={doVal === 1}
                  title={doVal === undefined ? "暂无读数" : "当前值 " + doVal}>{doVal ?? "—"}</span>
              </div>
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <footer className="plc-io-footer">
      <span>{signalCount ? `已上报 ${signalCount} 路 DI/DO` : "DSQC652 │ 16 路 DI / 16 路 DO"}</span>
      {signalCount > 0 && (
        <span className="plc-io-footer-meta ef-field">高电平 {highCount} 路</span>
      )}
    </footer>
  </section>;
}
