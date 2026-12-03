import { Camera, Clock3 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { fmtTime, type Capture, type Cycle, type Frame } from "../sim/types";
import {
  visionApi,
  type ShotNumber,
  type VisionSession,
  type VisionSessionSummary,
} from "../vision/api";
import {
  evidenceUrl,
  measurements,
  status,
  statusTone,
  time,
} from "../vision/presentation";
import { VisionRecordDialog } from "../vision/VisionRecordDialog";
import { CameraCapture } from "../vision/CameraCapture";
import { Button, ResultBadge } from "./common";
import { LiveRoutingEvidence } from "./RoutingEvidence";

export type InspectionSelection =
  | { kind: "latest" }
  | { kind: "saved"; record: VisionSessionSummary }
  | { kind: "operation"; cycleId?: string; shot?: ShotNumber };

type ArchiveResult =
  | { id: string; session: VisionSession; error?: never }
  | { id: string; session?: never; error: string };
const labelFor = (record: VisionSessionSummary) =>
  `${record.workpiece} · ${time(record.createdAt)}`;

function CaptureSection({
  image,
  workpiece,
  evidence,
  rows,
  reason,
  missing,
}: {
  image?: string;
  workpiece?: string;
  evidence?: ReactNode;
  rows: readonly (readonly string[])[];
  reason?: string;
  missing: string;
}) {
  return (
    <section className="inspection-shot">
      <figure className="inspection-figure">
        <div className="inspection-photo">
          {image ? (
            <img src={image} alt="质检照片" />
          ) : (
            <div className="photo-placeholder">
              <Camera size={24} aria-hidden="true" />
              <span>{missing}</span>
            </div>
          )}
        </div>
        {evidence && <div className="inspection-overlay">{evidence}</div>}
        {workpiece && (
          <figcaption className="inspection-serial">{workpiece}</figcaption>
        )}
      </figure>
      {rows.length > 0 && (
        <dl className="readings">
          {rows.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {reason && <p className="inspection-reason">{reason}</p>}
    </section>
  );
}

const measurement = (value?: number, unit = "", signed = false) =>
  value === undefined
    ? "—"
    : (signed && value > 0 ? "+" : "") + value.toFixed(2) + unit;

function OperationShot({
  sequence,
  shot,
  workpiece,
}: {
  sequence: ShotNumber;
  shot?: Capture;
  workpiece?: string;
}) {
  const values = shot?.measurements;
  const rows = shot?.glue ? [
    ["胶路覆盖率", shot.glue.coveragePct + "%"],
    ["胶宽中位值", shot.glue.widthMedianPx == null ? "—" : shot.glue.widthMedianPx + " px"],
    ["最长疑似缺口", shot.glue.longestGapPx == null ? "—" : shot.glue.longestGapPx + " px"],
  ] : !values || shot?.sessionId
    ? []
    : sequence === 1
      ? [
          [
            "定位偏差 X / Y",
            measurement(values.xMm, "", true) +
              " / " +
              measurement(values.yMm, " mm", true),
          ],
          ["方向偏差", measurement(values.angleDeg, "°", true)],
          ["定位区域", "PCB · 工装基准"],
        ]
      : [
          ["胶宽中位值", measurement(values.widthMm, " mm")],
          [
            "胶宽范围",
            values.widthMinMm === undefined
              ? "—"
              : measurement(values.widthMinMm) +
                "–" +
                measurement(values.widthMaxMm, " mm"),
          ],
          ["最长断点", measurement(values.gapMm, " mm")],
        ];
  return (
    <CaptureSection
      image={shot?.image ? (shot.sessionId ? shot.image : "/samples/" + shot.image) : undefined}
      workpiece={workpiece}
      rows={rows}
      reason={shot?.reason}
      missing={shot ? "该次采图缺失" : "暂无采图"}
      evidence={
        shot && (
          <>
            <span>{shot.capturedAt ? time(shot.capturedAt) : shot.at !== null && fmtTime(shot.at)}</span>
            <ResultBadge result={shot.result} />
          </>
        )
      }
    />
  );
}

export function InspectionPanel({
  selection,
  onSelect,
  frame,
  playbackCycle,
  onReplay,
}: {
  selection: InspectionSelection;
  onSelect(selection: InspectionSelection): void;
  frame: Frame | null;
  playbackCycle?: Cycle;
  onReplay(cycleId: string): void;
}) {
  const [latest, setLatest] = useState<VisionSession | null>();
  const [latestError, setLatestError] = useState(false);
  const [records, setRecords] = useState<VisionSessionSummary[]>();
  const [listError, setListError] = useState(false);
  const [listAttempt, setListAttempt] = useState(0);
  const [archive, setArchive] = useState<ArchiveResult>();
  const [archiveAttempt, setArchiveAttempt] = useState(0);
  const [openRecord, setOpenRecord] = useState<VisionSession | null>(null);
  const captureVersion = useRef(0);
  const selectedId =
    selection.kind === "saved" ? selection.record.id : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void visionApi
      .list(controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setRecords(
          response.sessions.filter(
            (record) => record.source !== "samples" && record.captureCount > 0,
          ),
        );
        setListError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setListError(true);
      });
    return () => controller.abort();
  }, [listAttempt]);

  useEffect(() => {
    if (selection.kind !== "latest") return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const version = captureVersion.current;
      try {
        const response = await visionApi.monitor(controller.signal);
        if (controller.signal.aborted) return;
        if (version === captureVersion.current) {
          setLatest(response.inspection);
          setLatestError(false);
        }
      } catch {
        if (controller.signal.aborted) return;
        if (version === captureVersion.current) setLatestError(true);
      }
      timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [selection.kind]);

  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    void visionApi
      .session(selectedId, controller.signal)
      .then((session) => {
        if (!controller.signal.aborted) setArchive({ id: selectedId, session });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setArchive({
            id: selectedId,
            error: error instanceof Error ? error.message : "无法读取采集记录",
          });
      });
    return () => controller.abort();
  }, [selectedId, archiveAttempt]);

  const archiveResult =
    selectedId && archive?.id === selectedId ? archive : undefined;
  const saved = selection.kind === "latest" ? latest : archiveResult?.session;
  const operation = selection.kind === "operation";
  const requestedCycle = operation ? selection.cycleId : undefined;
  const operationFrame =
    requestedCycle && requestedCycle === playbackCycle?.cycleId
      ? playbackCycle
      : !requestedCycle || requestedCycle === frame?.cycleId
        ? frame
        : null;
  const operationLabel = requestedCycle ?? operationFrame?.cycleId;
  const decisionId = operationFrame && "decisionInspectionId" in operationFrame ? operationFrame.decisionInspectionId : undefined;
  const operationShot = operation ? operationFrame?.captures.find(shot => shot.captureSeq === (selection.shot ?? 2) && (!decisionId || shot.sessionId === decisionId))
    ?? operationFrame?.captures.at(-1) : undefined;
  const savedShot = saved?.captures.at(-1);
  const archivedShot = selection.kind === "saved" ? savedShot : undefined;
  const archivedRows = measurements(archivedShot, true);
  const showLatestCard = selection.kind === "latest" && Boolean(saved && savedShot);
  const plcBound = Boolean(saved?.captures.some(shot => shot.bindingSource === "plc"));
  const options = records ?? [];
  const missingOption =
    selection.kind === "saved" &&
    !options.some((record) => record.id === selectedId)
      ? selection.record
      : undefined;
  const historical = missingOption ? [missingOption, ...options] : options;
  const missing = saved
    ? "该次采图缺失"
    : archiveResult?.error
      ? "无法读取采图"
      : (selectedId ? !archiveResult : latest === undefined && !latestError)
        ? "正在读取采图…"
        : "暂无采图";

  return (
    <div className="inspection">
      <Select
        value={selectedId ?? selection.kind}
        onOpenChange={(open) => {
          if (open) setListAttempt((value) => value + 1);
        }}
        onValueChange={(value) => {
          if (value === "latest") onSelect({ kind: "latest" });
          else {
            const record = historical.find((item) => item.id === value);
            if (record) {
              setArchive(undefined);
              onSelect({ kind: "saved", record });
            }
          }
        }}
      >
        <SelectTrigger
          aria-label="作业记录"
          className="inspection-record-select"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent
          position="popper"
          align="start"
          className="inspection-record-options"
        >
          <SelectItem value="latest">最新采集</SelectItem>
          {operation && (
            <SelectItem value="operation">
              {requestedCycle ? `${requestedCycle} · 作业证据` : "当前作业证据"}
            </SelectItem>
          )}
          <SelectSeparator />
          {historical.length ? (
            historical.map((record) => (
              <SelectItem key={record.id} value={record.id}>
                {labelFor(record)}
              </SelectItem>
            ))
          ) : (
            <SelectItem value="empty" disabled>
              {listError
                ? "无法读取历史作业"
                : records
                  ? "暂无历史采集记录"
                  : "读取历史作业…"}
            </SelectItem>
          )}
        </SelectContent>
      </Select>
      {selection.kind === "latest" && latestError && (
        <p className="inspection-connection" role="status">
          最新质检记录暂不可用
        </p>
      )}
      {archiveResult?.error && (
        <div className="inspection-record-error" role="alert">
          <span>{archiveResult.error}</span>
          <Button
            onClick={() => {
              setArchive(undefined);
              setArchiveAttempt((value) => value + 1);
            }}
          >
            重试
          </Button>
        </div>
      )}
      {selection.kind === "latest" && <CameraCapture onCaptured={session => {
        captureVersion.current++;
        setLatest(session);
        setLatestError(false);
      }} />}
      {showLatestCard && saved && savedShot && (
        <article className="inspection-record-card" aria-label="最近一次质检记录">
          <header className="inspection-record-head">
            <div className="inspection-record-id-group">
              <span className="inspection-record-label">作业编号</span>
              <strong className="inspection-record-id ef-field">{saved.workpiece}</strong>
            </div>
            <div className="inspection-record-status">
              <ResultBadge
                result={statusTone(savedShot)}
                label={savedShot.sequence === 2 ? undefined : status(savedShot)}
              />
            </div>
          </header>
          <dl className="inspection-record-meta">
            <div className="inspection-record-meta-row">
              <dt>检测配方</dt>
              <dd className="inspection-record-recipe">
                <span className="inspection-recipe-name">{saved.recipe.name}</span>
                <span className="inspection-version-tag ef-field">v{saved.recipe.revision}</span>
              </dd>
            </div>
            <div className="inspection-record-meta-row">
              <dt>采图时间</dt>
              <dd className="ef-field">
                <time dateTime={savedShot.capturedAt}>{time(savedShot.capturedAt)}</time>
              </dd>
            </div>
          </dl>
          {savedShot.reason && (
            <p className="inspection-record-reason">{savedShot.reason}</p>
          )}
          {plcBound && (
            <div className="inspection-record-routing">
              <LiveRoutingEvidence
                key={saved.id}
                workpiece={saved.workpiece}
                inspectionId={saved.id}
              />
            </div>
          )}
          <footer className="inspection-record-footer">
            <VisionRecordDialog
              record={openRecord ? { id: openRecord.id, session: openRecord } : null}
              trigger={
                <Button
                  className="camera-action inspection-record-trigger"
                  icon={<Clock3 size={16} />}
                >
                  查看质检记录
                </Button>
              }
              onOpenChange={(open) => setOpenRecord(open ? saved : null)}
            />
          </footer>
        </article>
      )}
      {!showLatestCard && saved && plcBound && (
        <div className="inspection-routing-box">
          <LiveRoutingEvidence
            key={saved.id}
            workpiece={saved.workpiece}
            inspectionId={saved.id}
          />
        </div>
      )}
      {operation && <OperationShot
        sequence={operationShot?.captureSeq ?? 2}
        workpiece={operationLabel}
        shot={operationShot}
      />}
      {selection.kind === "saved" && <CaptureSection
        image={archivedShot ? evidenceUrl(archivedShot, archivedShot.pose?.method === "outline") : undefined}
        workpiece={saved?.workpiece}
        rows={archivedRows}
        reason={archivedShot?.reason}
        missing={missing}
        evidence={archivedShot && <>
          <time dateTime={archivedShot.capturedAt}>{time(archivedShot.capturedAt)}</time>
          <ResultBadge result={statusTone(archivedShot)} label={status(archivedShot)} />
        </>}
      />}
      {!showLatestCard && (saved || (operation && operationLabel)) && <div className="inspection-actions">
        <VisionRecordDialog record={openRecord ? { id: openRecord.id, session: openRecord } : null}
          trigger={saved ? <Button className="camera-action" icon={<Clock3 size={16} />}>查看质检记录</Button> : undefined}
          onOpenChange={open => setOpenRecord(open ? (saved ?? null) : null)} />
        {operation && operationLabel && (
          <Button
            icon={<Clock3 size={16} />}
            onClick={() => onReplay(operationLabel)}
          >
            查看工件回放
          </Button>
        )}
      </div>}
    </div>
  );
}
