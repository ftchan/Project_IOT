import { ChevronDown, History } from "lucide-react";
import { Popover } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getCycleRecords } from "../sim/usePlayer";
import type { VisionSessionSummary } from "../vision/api";
import { time } from "../vision/presentation";
import type { InspectionSelection } from "./InspectionPanel";

const captureLabel = (record: VisionSessionSummary) => `${record.workpiece} · ${time(record.createdAt)}`;

function HistoryOptions({ search, selectedId, onSelect }: {
  search: string;
  selectedId?: string;
  onSelect(cycleId: string): void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const scrollArea = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const page = await getCycleRecords(search, request.cursor, controller.signal);
        if (controller.signal.aborted) return;
        setIds(previous => [...new Set([...previous, ...page.cycleIds])]);
        setNextCursor(page.nextCursor);
        setStatus("ready");
      } catch {
        if (!controller.signal.aborted) setStatus("failed");
      }
    }, search && request.cursor === null ? 220 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [request, search]);

  useEffect(() => {
    const button = moreButton.current;
    if (!button || status !== "ready" || !nextCursor) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) button.click();
    }, { root: scrollArea.current, rootMargin: "0px 0px 40px" });
    observer.observe(button);
    return () => observer.disconnect();
  }, [nextCursor, status]);

  return <div className="inspection-history-scroll" ref={scrollArea} aria-label="往期作业列表">
    <ul className="inspection-picker-list">
      {ids.map(id => <li key={id}>
        <button type="button" className="inspection-picker-option" aria-current={id === selectedId || undefined}
          onClick={() => onSelect(id)}>{id}</button>
      </li>)}
    </ul>
    {status === "loading" && <p className="inspection-picker-status" role="status">正在加载作业…</p>}
    {status === "failed" && <p className="inspection-picker-status" role="status">
      无法读取往期作业 <Button size="sm" variant="outline" onClick={() => {
        setStatus("loading");
        setRequest({ cursor: request.cursor });
      }}>重试</Button>
    </p>}
    {status === "ready" && !ids.length && <p className="inspection-picker-status" role="status">
      {search ? "未找到匹配的作业" : "暂无往期作业"}
    </p>}
    {status === "ready" && nextCursor && <Button className="inspection-picker-more" variant="ghost" size="sm"
      ref={moreButton} onClick={() => {
        setStatus("loading");
        setRequest({ cursor: nextCursor });
      }}>加载更多作业</Button>}
  </div>;
}

export function InspectionRecordPicker({ selection, onSelect, records, recordsError, onOpen }: {
  selection: InspectionSelection;
  onSelect(selection: InspectionSelection): void;
  records?: VisionSessionSummary[];
  recordsError: boolean;
  onOpen(): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const labelId = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const search = query.trim();
  const operation = selection.kind === "operation";
  const selectedId = selection.kind === "history" ? selection.cycleId : undefined;
  const operationLabel = operation && selection.cycleId ? `${selection.cycleId} · 作业证据` : "当前作业证据";
  const selectedRecord = selection.kind === "saved" ? selection.record : undefined;
  const captured = records ?? [];
  const captureOptions = selectedRecord && !captured.some(record => record.id === selectedRecord.id)
    ? [selectedRecord, ...captured] : captured;
  const label = selection.kind === "announcement" ? `${selection.event.cycleId} · 播报回看`
    : selectedId ?? (selectedRecord ? captureLabel(selectedRecord) : operation ? operationLabel : "最新采集");

  function select(value: InspectionSelection) {
    onSelect(value);
    setOpen(false);
  }

  return <Popover.Root open={open} onOpenChange={visible => {
    setOpen(visible);
    if (visible) { setQuery(""); onOpen(); }
  }}>
    <Popover.Trigger asChild>
      <Button variant="outline" className="inspection-picker-trigger inspection-record-select" aria-label="作业记录"
        aria-describedby={labelId}>
        <History size={16} aria-hidden="true" />
        <span id={labelId} title={label}>{label}</span><ChevronDown aria-hidden="true" />
      </Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="inspection-picker" align="start" sideOffset={4} collisionPadding={8}
        aria-label="选择质检记录" onOpenAutoFocus={event => {
          event.preventDefault();
          searchField.current?.focus({ preventScroll: true });
        }}>
        <Input ref={searchField} type="search" aria-label="搜索作业编号" placeholder="搜索作业编号"
          className="inspection-picker-search" maxLength={80} value={query} onChange={event => setQuery(event.target.value)} />
        {!search && <div className="inspection-picker-current">
          <button type="button" className="inspection-picker-option" aria-current={selection.kind === "latest" || undefined}
            onClick={() => select({ kind: "latest" })}>最新采集</button>
          {(operation || selection.kind === "announcement") && <button type="button" className="inspection-picker-option" aria-current onClick={() => setOpen(false)}>
            {label}
          </button>}
        </div>}
        <p className="inspection-picker-heading">往期作业</p>
        <HistoryOptions key={search} search={search} selectedId={selectedId}
          onSelect={cycleId => select({ kind: "history", cycleId })} />
        {!search && <details className="inspection-picker-captures" open={selectedRecord ? true : undefined}>
          <summary>采图记录</summary>
          <ul className="inspection-picker-list">
            {captureOptions.map(record => <li key={record.id}>
              <button type="button" className="inspection-picker-option" aria-current={record.id === selectedRecord?.id || undefined}
                onClick={() => select({ kind: "saved", record })}>{captureLabel(record)}</button>
            </li>)}
            {!captureOptions.length && <li className="inspection-picker-status" role="status">
              {recordsError ? "无法读取采图记录" : records ? "暂无历史采集记录" : "正在读取采图记录…"}
            </li>}
          </ul>
        </details>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
