import { localHost } from "./assistantLan";
import { Camera, CirclePlay, FileSearch } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { productionReportWording } from "../lib/reportWording";
import { fmtTime, type Capture, type Cycle, type Frame, type QualityAnnouncement } from "../sim/types";
import { getCycle } from "../sim/usePlayer";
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
import { PhotoPreviewDialog } from "../vision/PhotoPreview";
import type { VisionRecordSelection } from "../vision/VisionResults";
import { CameraMetrics } from "../vision/CameraMetrics";
import { PreviewOverlay } from "../vision/PreviewOverlay";
import { useRemoteVideo } from "../vision/useRemoteVideo";
import { useUsbCamera } from "../vision/useUsbCamera";
import { CameraCapture } from "../vision/CameraCapture";
import { Button, ResultBadge } from "./common";
import { InspectionRecordPicker } from "./InspectionRecordPicker";
import { LiveRoutingEvidence, RoutingEvidence } from "./RoutingEvidence";

export type InspectionSelection =
  | { kind: "latest" }
  | { kind: "announcement"; event: QualityAnnouncement }
  | { kind: "saved"; record: VisionSessionSummary }
  | { kind: "history"; cycleId: string }
  | { kind: "operation"; cycleId?: string; shot?: ShotNumber };

type ArchiveResult =
  | { id: string; session: VisionSession; error?: never }
  | { id: string; session?: never; error: string };
function CaptureSection({
  image,
  workpiece,
  evidence,
  rows,
  reason,
  missing,
  preview,
}: {
  image?: string;
  workpiece?: string;
  evidence?: ReactNode;
  rows: readonly (readonly string[])[];
  reason?: string;
  missing: string;
  preview?: boolean;
}) {
  return (
    <section className="inspection-shot">
      <figure className="inspection-figure">
        <div className="inspection-photo">
          {image ? (
            preview ? <PhotoPreviewDialog src={image} alt="质检照片" /> : <img src={image} alt="质检照片" />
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
  missing = "暂无采图",
  preview,
}: {
  sequence: ShotNumber;
  shot?: Capture;
  workpiece?: string;
  missing?: string;
  preview?: boolean;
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
      missing={shot ? "该次采图缺失" : missing}
      preview={preview}
      evidence={
        shot && (
          <>
            <span>{shot.capturedAt ? time(shot.capturedAt) : shot.at !== null && fmtTime(shot.at)}</span>
            <ResultBadge result={shot.result} />
            {shot.evidenceSource === "preset" && <span>预设照片</span>}
          </>
        )
      }
    />
  );
}

function ArchivedOperationInspection({ cycleId, onReplay }: {
  cycleId: string;
  onReplay(cycleId: string): void;
}) {
  const [cycle, setCycle] = useState<Cycle>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selectedCapture, setSelectedCapture] = useState<string>();
  const [record, setRecord] = useState<VisionRecordSelection | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void getCycle(cycleId, controller.signal, false).then(value => {
      if (!controller.signal.aborted) setCycle(value);
    }).catch(cause => {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : "无法读取作业质检结果");
      }
    });
    return () => controller.abort();
  }, [cycleId, attempt]);

  if (error) return <div className="inspection-record-error" role="alert">
    <span>{error}</span>
    <Button onClick={() => {
      setError("");
      setAttempt(value => value + 1);
    }}>重试</Button>
  </div>;
  if (!cycle) return <p className="inspection-connection" role="status">正在读取作业质检结果…</p>;

  const decision = cycle.captures.find(shot =>
    shot.captureSeq === 2 && Boolean(cycle.decisionInspectionId) && shot.sessionId === cycle.decisionInspectionId,
  );
  const captureKey = (shot: Capture) => `${shot.sessionId ?? shot.cycleId}/${shot.captureSeq}`;
  const shot = (selectedCapture && cycle.captures.find(item => captureKey(item) === selectedCapture))
    || decision || cycle.captures.at(-1);

  return <>
    {shot && cycle.captures.length > 1 && <Select value={captureKey(shot)} onValueChange={setSelectedCapture}>
      <SelectTrigger aria-label="采图记录" className="inspection-record-select"><SelectValue /></SelectTrigger>
      <SelectContent className="inspection-record-options">
        {cycle.captures.map(capture => (
          <SelectItem key={captureKey(capture)} value={captureKey(capture)}>
            {capture.captureSeq === 1 ? "定位" : capture.result === "ok" ? "质检 OK" : "质检 NG"}
            {capture.capturedAt ? ` · ${time(capture.capturedAt)}` : ""}
            {capture === decision ? " · 作业判定" : ""}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>}
    <OperationShot sequence={shot?.captureSeq ?? 2} shot={shot} workpiece={cycleId} missing="该作业暂无质检照片" preview />
    {(cycle.destination || cycle.routingConflict || Boolean(cycle.routingEvents?.length)) && (
      <div className="inspection-routing-box"><RoutingEvidence cycle={cycle} /></div>
    )}
    <div className="inspection-actions">
      {shot?.sessionId && <VisionRecordDialog
        record={record}
        trigger={<Button className="camera-action" icon={<FileSearch size={16} aria-hidden="true" />}>查看质检记录</Button>}
        onOpenChange={open => setRecord(open && shot.sessionId ? { id: shot.sessionId, sequence: shot.captureSeq } : null)}
      />}
      <Button className="inspection-replay" icon={<CirclePlay size={16} aria-hidden="true" />} onClick={() => onReplay(cycleId)}>查看工件回放</Button>
    </div>
  </>;
}

function AnnouncedInspection({ event }: { event: QualityAnnouncement }) {
  const [open, setOpen] = useState(false);
  const report = event.text ?? event.reason;
  return <>
    <CaptureSection image={event.annotationUrl ?? event.imageUrl} workpiece={productionReportWording(event.cycleId)}
      rows={[]} reason={report ? productionReportWording(report) : undefined} missing="暂无质检照片" preview
      evidence={<>
        <time dateTime={event.capturedAt}>{time(event.capturedAt)}</time>
        <ResultBadge result={event.result} />
      </>} />
    {event.imageUrl && <div className="inspection-actions">
      <VisionRecordDialog record={open ? { id: event.id } : null} onOpenChange={setOpen}
        trigger={<Button className="camera-action" icon={<FileSearch size={16} aria-hidden="true" />}>查看质检记录</Button>} />
    </div>}
  </>;
}

function WorkstationPreview() {
  // An empty device selection follows the shared workstation camera.
  const camera = useUsbCamera(true, "");
  const rtc = useRemoteVideo(camera.rtcToken);
  const image = useRef<HTMLImageElement>(null);
  const attach = useCallback((element: HTMLImageElement | null) => {
    image.current = element;
    if (element) return () => {
      // A detached MJPEG image can keep downloading alongside WebRTC.
      element.removeAttribute("src");
      image.current = null;
    };
  }, []);
  return <div className="camera-capture">
    <div className="camera-feed">
      <video ref={rtc.video} autoPlay playsInline muted hidden={!rtc.active} aria-label="工作站相机实时预览" />
      {camera.preview && !rtc.active && <img ref={attach} key={camera.preview} src={camera.preview} alt="工作站相机实时预览"
        onError={() => camera.previewFailed(camera.preview)} />}
      {camera.preview && camera.canCapture && !camera.problem &&
        <PreviewOverlay key={"overlay-" + camera.preview} source={rtc.active ? rtc.video : image}
          token={camera.previewToken} tracking={camera.stats?.sharedTracking} />}
      {(!camera.preview || camera.problem) && <div className="camera-placeholder">
        <span role="status">{camera.problem || "正在连接工作站相机…"}</span>
        {!camera.opening && <Button onClick={camera.detectConnection}>重新连接</Button>}
      </div>}
    </div>
    <CameraMetrics stats={camera.stats} remote={rtc} />
  </div>;
}

export function InspectionPanel({
  selection,
  onSelect,
  frame,
  playbackCycle,
  simulation,
  simulatedInspection,
  onReplay,
}: {
  selection: InspectionSelection;
  onSelect(selection: InspectionSelection): void;
  frame: Frame | null;
  playbackCycle?: Cycle;
  simulation: boolean;
  simulatedInspection?: QualityAnnouncement;
  onReplay(cycleId: string): void;
}) {
  const [latest, setLatest] = useState<VisionSession | null>();
  const [standaloneSimulationCapture, setStandaloneSimulationCapture] = useState<{
    session: VisionSession; simulationId?: string;
  }>();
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
    if (selection.kind !== "latest" || simulation) return;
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
  }, [selection.kind, simulation]);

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
  const showLiveLatest = selection.kind === "latest" && !simulation;
  const manualInSimulation = simulation && standaloneSimulationCapture?.simulationId === simulatedInspection?.id
    ? standaloneSimulationCapture?.session : undefined;
  const saved = selection.kind === "latest" ? (simulation ? manualInSimulation : latest) : archiveResult?.session;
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
  const missing = saved
    ? "该次采图缺失"
    : archiveResult?.error
      ? "无法读取采图"
      : (selectedId ? !archiveResult : latest === undefined && !latestError)
        ? "正在读取采图…"
        : "暂无采图";
  const historicalCycleId = selection.kind === "history" ? selection.cycleId : undefined;

  return (
    <div className="inspection">
      <InspectionRecordPicker selection={selection} records={records} recordsError={listError}
        onOpen={() => setListAttempt(value => value + 1)}
        onSelect={value => {
          if (value.kind === "saved" && value.record.id !== selectedId) setArchive(undefined);
          onSelect(value);
        }} />
      {historicalCycleId && <ArchivedOperationInspection key={historicalCycleId} cycleId={historicalCycleId} onReplay={onReplay} />}
      {selection.kind === "announcement" && <AnnouncedInspection key={selection.event.id} event={selection.event} />}
      {selection.kind === "latest" && simulation && !manualInSimulation && (
        simulatedInspection ? <AnnouncedInspection key={simulatedInspection.id} event={simulatedInspection} />
          : <p className="inspection-connection" role="status">等待质检结果</p>
      )}
      {showLiveLatest && latestError && (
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
      {!localHost() && selection.kind === "latest" && <WorkstationPreview />}
      {localHost() && selection.kind === "latest" && <CameraCapture reviewOnCapture showImageCapture onCaptured={session => {
        captureVersion.current++;
        setLatest(session);
        setLatestError(false);
        if (simulation) setStandaloneSimulationCapture({ session, simulationId: simulatedInspection?.id });
        setListAttempt(value => value + 1);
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
          <div className="inspection-photo">
            <PhotoPreviewDialog src={savedShot.imageUrl} alt="本次质检照片" />
          </div>
          <dl className="inspection-record-meta">
            {savedShot.evidenceSource === "preset" && <div className="inspection-record-meta-row">
              <dt>照片来源</dt>
              <dd>{savedShot.status.toUpperCase()} 预设照片</dd>
            </div>}
            {savedShot.judgmentSource === "operator" ? <div className="inspection-record-meta-row">
              <dt>判定方式</dt>
              <dd>人工质检</dd>
            </div> : <div className="inspection-record-meta-row">
              <dt>检测配方</dt>
              <dd className="inspection-record-recipe">
                <span className="inspection-recipe-name">{saved.recipe.name}</span>
                <span className="inspection-version-tag ef-field">v{saved.recipe.revision}</span>
              </dd>
            </div>}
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
                  icon={<FileSearch size={16} aria-hidden="true" />}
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
        preview
        evidence={archivedShot && <>
          <time dateTime={archivedShot.capturedAt}>{time(archivedShot.capturedAt)}</time>
          <ResultBadge result={statusTone(archivedShot)} label={status(archivedShot)} />
        </>}
      />}
      {!showLatestCard && (saved || (operation && operationLabel)) && <div className="inspection-actions">
        <VisionRecordDialog record={openRecord ? { id: openRecord.id, session: openRecord } : null}
          trigger={saved ? <Button className="camera-action" icon={<FileSearch size={16} aria-hidden="true" />}>查看质检记录</Button> : undefined}
          onOpenChange={open => setOpenRecord(open ? (saved ?? null) : null)} />
        {operation && operationLabel && (
          <Button
            className="inspection-replay"
            icon={<CirclePlay size={16} aria-hidden="true" />}
            onClick={() => onReplay(operationLabel)}
          >
            查看工件回放
          </Button>
        )}
      </div>}
    </div>
  );
}
