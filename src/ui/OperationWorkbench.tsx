import { Database, Plus, Trash2 } from "lucide-react";
import { QualityHandoff } from "./QualityHandoff";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { REAL_IO_POINT_PRESETS } from "../blueprint/plcMemoryMap";
import { PLC_INPUT, PLC_OUTPUT, type Operation } from "../scene/document";
import { ioActionLabels, writeIoSetting } from "../sim/ioDebug";
import {
  IO_ACTIONS,
  LINE_API,
  STEPS,
  type ConveyorDirection,
  type ConveyorDirections,
  type IoPointStatus,
} from "../sim/types";
import type { TelemetryFeed } from "../sim/useTelemetry";
import {
  Button,
  Notice,
  Panel,
  deviceLabels,
  liveOperationLabel,
} from "./common";
import { IoSwitch } from "./IoSwitch";
import "./operation.css";

const noPoints: IoPointStatus[] = [];
const defaultDirections: ConveyorDirections = { infeed: "forward", uv: "forward" };
const conveyorRows: readonly {
  key: keyof ConveyorDirections;
  label: string;
  forwardHint: string;
  reverseHint: string;
}[] = [
  { key: "infeed", label: "普通传送带", forwardHint: "+Z → -Z", reverseHint: "-Z → +Z" },
  { key: "uv", label: "UV 灯传送带", forwardHint: "+X → -X", reverseHint: "-X → +X" },
];
const directionChoices: readonly { value: ConveyorDirection; label: string }[] = [
  { value: "forward", label: "正向" },
  { value: "reverse", label: "反向" },
];

export function OperationWorkbench({
  feed,
  plan,
  onBlueprint,
  focusIo,
}: {
  feed: TelemetryFeed;
  plan: readonly Operation[] | null;
  onBlueprint(): void;
  focusIo: boolean;
}) {
  const status = useSyncExternalStore(feed.subscribe, feed.getWorkcell);
  const connection = useSyncExternalStore(feed.subscribe, feed.getConnection);
  const [applying, setApplying] = useState(false);
  const [writing, setWriting] = useState(false);
  const [planProblem, setPlanProblem] = useState("");
  const [ioProblem, setIoProblem] = useState<{
    area: "debug" | "conveyor" | "points";
    message: string;
  } | null>(null);
  const [address, setAddress] = useState("");
  const [action, setAction] = useState("");
  const planPending = useRef(false);
  const ioPending = useRef(false);
  const ioHeading = useRef<HTMLHeadingElement>(null);
  const online = connection === "online" && status !== null;
  const debugEnabled = status?.ioDebugEnabled ?? false;
  const directions = status?.conveyorDirections ?? defaultDirections;
  const points = status?.ioPoints ?? noPoints;
  const usedActions = new Set(points.map((point) => point.action));
  const unlinked = STEPS.find((step) => step.id === status?.unlinkedStage);

  useEffect(() => {
    if (focusIo) ioHeading.current?.focus();
  }, [focusIo]);

  async function applyPlan() {
    if (planPending.current || !online || plan === null) return;
    planPending.current = true;
    setApplying(true);
    setPlanProblem("");
    try {
      const response = await fetch(LINE_API + "/operation-mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error();
    } catch {
      setPlanProblem("无法应用点位，请检查本机服务后重试。");
    } finally {
      planPending.current = false;
      setApplying(false);
    }
  }

  async function writeIo(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    body?: object,
  ) {
    if (ioPending.current || !online) return false;
    ioPending.current = true;
    setWriting(true);
    setIoProblem(null);
    try {
      await writeIoSetting(path, method, body);
      return true;
    } catch (cause) {
      setIoProblem({
        area: path === "/io-debug" ? "debug" : path === "/conveyor-directions" ? "conveyor" : "points",
        message: cause instanceof Error ? cause.message : "无法更新 I/O 设置。",
      });
      return false;
    } finally {
      ioPending.current = false;
      setWriting(false);
    }
  }

  async function addPoint(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pointAddress = address.trim().toUpperCase();
    if (
      !pointAddress ||
      (!PLC_INPUT.test(pointAddress) && !PLC_OUTPUT.test(pointAddress))
    ) {
      setIoProblem({
        area: "points",
        message: "请输入 I 或 Q 位地址，例如 Q0.3，位号为 0–7。",
      });
      return;
    }
    if (!action || usedActions.has(action)) {
      setIoProblem({ area: "points", message: "请选择一个可用的全景动作。" });
      return;
    }
    if (
      await writeIo("/io-points", "POST", { address: pointAddress, action })
    ) {
      setAddress("");
      setAction("");
    }
  }

  async function applyRealIoPresets() {
    if (ioPending.current || !online) return;
    ioPending.current = true;
    setWriting(true);
    setIoProblem(null);
    try {
      for (const existing of points) {
        await writeIoSetting("/io-points/" + existing.address, "DELETE");
      }
      for (const preset of REAL_IO_POINT_PRESETS) {
        await writeIoSetting("/io-points", "POST", {
          address: preset.address,
          action: preset.action,
        });
      }
    } catch (cause) {
      setIoProblem({
        area: "points",
        message: cause instanceof Error ? cause.message : "载入点表预设失败。",
      });
    } finally {
      ioPending.current = false;
      setWriting(false);
    }
  }

  return (
    <section
      className="vision-workbench operation-workbench"
      aria-labelledby="operation-heading"
    >
      <header className="vision-title">
        <div className="vision-title-copy">
          <h1 id="operation-heading">真实作业</h1>
          <p className="developer-page-desc">管理现场 PLC / ABB 接入状态、点位绑定与 I/O 模拟调试。</p>
        </div>
      </header>
      <Panel
        className="operation-panel operation-debug"
        data-enabled={debugEnabled}
        aria-labelledby="io-debug-heading"
      >
        <header className="operation-debug-header">
          <div className="operation-io-title">
            <h2 id="io-debug-heading" ref={ioHeading} tabIndex={-1}>
              IO调试
            </h2>
            <p id="io-debug-description" className="operation-note">
              {debugEnabled
                ? "PLC 点位校验已暂停，可在全景监控切换模拟信号。"
                : "开启后可在全景监控模拟 I/O 信号，同时暂停 PLC 点位校验。"}
            </p>
          </div>
          {debugEnabled && (
            <a
              className="operation-monitor-link"
              href="#monitor?panel=io-debug"
            >
              打开全景监控
            </a>
          )}
          <IoSwitch
            label="IO调试"
            description="io-debug-description"
            enabled={debugEnabled}
            disabled={!online || writing}
            onChange={(enabled) =>
              void writeIo("/io-debug", "PUT", { enabled })
            }
          />
        </header>
        {ioProblem?.area === "debug" && <Notice>{ioProblem.message}</Notice>}
      </Panel>
      <QualityHandoff />
      <Panel
        className="operation-panel operation-conveyor"
        aria-labelledby="conveyor-direction-heading"
      >
        <header className="operation-conveyor-header">
          <h2 id="conveyor-direction-heading">传送带方向</h2>
          <p className="operation-note">
            控制全景监控中普通传送带与 UV 灯传送带的运转及工件输送方向。
          </p>
        </header>
        <div className="operation-conveyor-grid">
          {conveyorRows.map((row) => {
            const current = directions[row.key];
            return (
              <div key={row.key} className="operation-conveyor-row">
                <div className="operation-conveyor-meta">
                  <span className="operation-conveyor-name">{row.label}</span>
                  <span className="operation-note">
                    {current === "forward" ? row.forwardHint : row.reverseHint}
                  </span>
                </div>
                <div
                  className="operation-direction-group"
                  role="group"
                  aria-label={row.label + "方向"}
                >
                  {directionChoices.map((choice) => {
                    const selected = current === choice.value;
                    return (
                      <Button
                        key={choice.value}
                        tone={selected ? "accent" : "soft"}
                        aria-pressed={selected}
                        disabled={!online || writing || selected}
                        onClick={() =>
                          void writeIo("/conveyor-directions", "PUT", {
                            [row.key]: choice.value,
                          })
                        }
                      >
                        {choice.label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
        {ioProblem?.area === "conveyor" && <Notice>{ioProblem.message}</Notice>}
      </Panel>
      <div className="operation-body">
        <Panel
          className="operation-panel operation-points"
          aria-labelledby="io-debug-points-heading"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
            <h2 id="io-debug-points-heading">I/O 调试点位</h2>
            <Button
              tone="soft"
              icon={<Database size={15} />}
              disabled={!online || writing}
              onClick={() => void applyRealIoPresets()}
            >
              载入点表预设
            </Button>
          </div>
          <form
            className="operation-io-form"
            onSubmit={(event) => void addPoint(event)}
          >
            <div>
              <Label htmlFor="io-debug-address">IO 地址</Label>
              <Input
                id="io-debug-address"
                placeholder="例如 Q0.3"
                value={address}
                maxLength={10}
                spellCheck={false}
                autoComplete="off"
                required
                disabled={!online || writing}
                onChange={(event) => setAddress(event.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="io-debug-action">全景动作</Label>
              <Select
                value={action}
                onValueChange={setAction}
                disabled={!online || writing}
              >
                <SelectTrigger
                  id="io-debug-action"
                  className="operation-action-select"
                >
                  <SelectValue placeholder="选择全景动作" />
                </SelectTrigger>
                <SelectContent>
                  {IO_ACTIONS.map((item) => (
                    <SelectItem
                      key={item.id}
                      value={item.id}
                      disabled={usedActions.has(item.id)}
                    >
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              type="submit"
              tone="accent"
              disabled={
                !online || writing || usedActions.size === IO_ACTIONS.length
              }
              icon={<Plus size={16} />}
            >
              添加 IO 点
            </Button>
          </form>
          {ioProblem?.area === "points" && <Notice>{ioProblem.message}</Notice>}
          {points.length ? (
            <table className="operation-bindings">
              <caption className="sr-only">已绑定的 I/O 点位</caption>
              <thead>
                <tr>
                  <th scope="col">地址</th>
                  <th scope="col">全景动作</th>
                  <th scope="col">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {points.map((point) => (
                  <tr key={point.address}>
                    <th scope="row">
                      <code>{point.address}</code>
                    </th>
                    <td>{ioActionLabels.get(point.action)}</td>
                    <td>
                      <Button
                        tone="plain"
                        disabled={!online || writing}
                        aria-label={"移除 " + point.address}
                        title={"移除 " + point.address}
                        icon={<Trash2 size={16} />}
                        onClick={() =>
                          void writeIo("/io-points/" + point.address, "DELETE")
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="operation-empty">暂无调试点位</p>
          )}
        </Panel>
        <Panel
          className="operation-panel"
          aria-labelledby="operation-devices-heading"
        >
          <h2 id="operation-devices-heading">现场接入</h2>
          {!debugEnabled && (
            <p
              className="operation-state"
              data-ready={status?.liveReady ?? false}
              role="status"
            >
              {liveOperationLabel(status)}
            </p>
          )}
          <dl className="operation-devices" aria-label="现场数据接入状态">
            <div>
              <dt>PLC I/O</dt>
              <dd data-state={status?.plc}>
                {status ? deviceLabels[status.plc] : "—"}
              </dd>
            </div>
            <div>
              <dt>ABB Robot</dt>
              <dd data-state={status?.abb}>
                {status ? deviceLabels[status.abb] : "—"}
              </dd>
            </div>
          </dl>
          <section
            className="operation-mapping"
            aria-labelledby="operation-points-heading"
          >
            <h3 id="operation-points-heading">PLC I/O 点位绑定</h3>
            <p className="operation-note">
              {status?.planValid || debugEnabled
                ? `已保存 ${status?.pointCount ?? 0} 个现场点位。`
                : "在作业蓝图中保存工序的输入和输出地址，再应用点位。"}
            </p>
            {!!status?.missingPoints.length && (
              <p className="operation-note">
                未上报点位 <code>{status.missingPoints.join("、")}</code>
              </p>
            )}
            {unlinked && (
              <p className="operation-note">
                当前工序「{unlinked.label}」未绑定点位。
              </p>
            )}
            <div className="operation-actions">
              <Button onClick={onBlueprint}>打开作业蓝图</Button>
              <Button
                disabled={applying || !online || plan === null}
                onClick={() => void applyPlan()}
              >
                {applying ? "正在应用…" : "应用已保存点位"}
              </Button>
            </div>
            {planProblem && <Notice>{planProblem}</Notice>}
          </section>
        </Panel>
      </div>
    </section>
  );
}
