import {
  CheckCircle2, ChevronLeft, ChevronRight, Circle, CirclePlus, CornerDownLeft, Eye, EyeOff, Hand, ImageIcon,
  Lock, LockOpen, Maximize, Minus, MousePointer2, Plus, Redo2, Trash2, Undo2, VectorPolygon, WandSparkles,
} from "lucide-react";
import { memo, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { imageUrl, suggest, type Lid, type Marks, type Point, type Sample } from "./api";
import { PhotoExport } from "./PhotoExport";
import {
  clamp, complete, corner, fitLid, inside, pixel, round, translate, validBoard, zoomAt, type Target, type View,
} from "./editorGeometry";
import "./editor.css";

const targets = ["board", "blue", "green"] as const;
const lids = ["blue", "green"] as const;
const names = { board: "电路板", blue: "蓝色电容", green: "绿色电容" };
const corners = ["左上", "右上", "右下", "左下"];
const color = (key: Target) => "var(--" + key + ")";
const missing = (marks: Marks) => targets.find(key => key === "board" ? marks.board?.length !== 4 : !marks[key]);

type EditorProps = {
  samples: Sample[];
  selected?: Sample;
  onSelect(id: string): void;
  onSave(id: string, marks: Marks, next: boolean): Promise<void>;
  onDirty(dirty: boolean): void;
};
type Tool = Target | "pointer" | "pan";
type Gesture = { id: number; at: Point; view: View } & (
  | { action: "pan" }
  | { action: "move"; key: Target }
  | { action: "vertex"; index: number }
  | { action: "radius"; key: "blue" | "green"; lid: Lid }
);

function position(event: PointerEvent<SVGSVGElement>): Point {
  const rect = event.currentTarget.getBoundingClientRect();
  return [event.clientX - rect.left, event.clientY - rect.top];
}

function coordinate(point: Point, source: View): Point {
  return [point[0] * source.scale + source.x, point[1] * source.scale + source.y];
}

function Tag({ target, anchor, bounds }: { target: Target; anchor: Point; bounds: Point }) {
  const [x, y] = anchor;
  if (x < 0 || y < 0 || x > bounds[0] || y > bounds[1]) return null;
  const width = target === "board" ? 62 : 74;
  const left = clamp(x + (target === "green" ? 20 : -width - 20), 4, bounds[0] - width - 4);
  const top = y < 48 ? y + 22 : y - 42;
  return <g pointerEvents="none">
    <line x1={x} y1={y} x2={left + width / 2} y2={top + 12} stroke={color(target)} strokeWidth="2" />
    <rect x={left} y={top} width={width} height="24" rx="4" stroke="var(--primary-foreground)" fill={color(target)} />
    <text x={left + width / 2} y={top + 16.5} textAnchor="middle" fill="var(--primary-foreground)" fontSize="13" fontWeight="600">{names[target]}</text>
  </g>;
}

const Thumb = memo(function Thumb({ sample, current, open }: { sample: Sample; current: boolean; open(id: string): void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (current && ref.current) {
      const item = ref.current;
      const tray = item.parentElement!;
      tray.scrollLeft = item.offsetLeft - (tray.clientWidth - item.offsetWidth) / 2;
    }
  }, [current]);
  return <button ref={ref} type="button" onClick={() => open(sample.id)} aria-current={current ? "true" : undefined} title={sample.name}>
    <img alt="" src={imageUrl(sample.id, true)} loading="lazy" />
    {complete(sample.marks) && <CheckCircle2 aria-label="已标注" size={17} />}
    <span>{sample.name}</span>
  </button>;
});

function PixelField({ label, value, onEdit }: { label: string; value: number; onEdit(n: number): void }) {
  const [input, setInput] = useState<string>();
  return <label className="le-value">{label}
    <input type="number" step="0.1" value={input ?? value}
      onChange={event => setInput(event.currentTarget.value)}
      onKeyDown={event => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") setInput(undefined);
      }}
      onBlur={event => {
        const n = event.currentTarget.valueAsNumber;
        setInput(undefined);
        if (Number.isFinite(n) && n !== value) onEdit(round(n));
      }} />
    <span>px</span>
  </label>;
}

export default function Editor({ samples, selected, onSave, onSelect, onDirty }: EditorProps) {
  const id = selected?.id ?? "";
  const dimensions = selected ?? { width: 1, height: 1 };
  const { width, height } = dimensions;
  const index = samples.findIndex(s => s.id === id);
  const [history, setHistory] = useState<Marks[]>([selected?.marks ?? {}]);
  const [step, setStep] = useState(0);
  const [baseline, setBaseline] = useState(selected?.marks ?? {});
  const saved = history[step];
  const [preview, setPreview] = useState<Marks>();
  const marks = preview ?? saved;
  const [tool, setTool] = useState<Tool>(missing(marks) ?? "pointer");
  const [active, setActive] = useState<Target>(missing(marks) ?? "blue");
  const [locks, setLocks] = useState<Partial<Record<Target, boolean>>>({});
  const [hidden, setHidden] = useState<Partial<Record<Target, boolean>>>({});
  const [busy, setBusy] = useState<"save" | "suggest">();
  const [notice, setNotice] = useState("");
  const canvas = useRef<SVGSVGElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [size, setSize] = useState<Point>([1, 1]);
  const [adjusted, setAdjusted] = useState<View>();
  const fit = Math.max(0.001, Math.min((size[0] - 16) / width, (size[1] - 16) / height));
  const center: Point = [size[0] / 2, size[1] / 2];
  const view = adjusted ?? { scale: fit, x: center[0] - width * fit / 2, y: center[1] - height * fit / 2 };
  const image = selected ? imageUrl(id) : undefined;
  const dirty = JSON.stringify(saved) !== JSON.stringify(baseline);
  const badBoard = marks.board?.length === 4 && !validBoard(marks.board);
  const allHidden = targets.every(key => hidden[key]);
  const done = targets.filter(key => key === "board" ? marks.board?.length === 4 && !badBoard : !!marks[key]).length;
  const lid = active === "board" ? undefined : marks[active];

  useEffect(() => { onDirty(dirty); }, [onDirty, dirty]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect }]) => {
      setSize([contentRect.width, contentRect.height]);
      setAdjusted(undefined);
    });
    observer.observe(canvas.current!);
    return () => observer.disconnect();
  }, []);

  function commit(next: Marks) {
    if (JSON.stringify(next) === JSON.stringify(saved)) return;
    const list = [...history.slice(0, step + 1), next].slice(-101);
    setHistory(list);
    setStep(list.length - 1);
    setNotice("");
  }

  function choose(key: Target, redraw = false) {
    setActive(key);
    setHidden(prev => ({ ...prev, [key]: false }));
    setTool(!locks[key] && (redraw || !marks[key] || (key === "board" && marks.board?.length !== 4)) ? key : "pointer");
  }

  function advance(next: Marks) {
    if (next.board?.length === 4 && !validBoard(next.board)) {
      setActive("board");
      setTool("pointer");
      return;
    }
    const key = missing(next);
    if (key && !locks[key]) choose(key, true);
    else setTool("pointer");
  }

  function undo(offset: number) {
    if (gesture.current || busy) return;
    const i = clamp(step + offset, 0, history.length - 1);
    setStep(i);
    setNotice("");
    if (missing(saved) !== missing(history[i])) advance(history[i]);
  }

  function remove() {
    if (locks[active] || !marks[active]) return;
    const next = { ...marks };
    delete next[active];
    commit(next);
    choose(active, true);
  }

  async function fill() {
    setBusy("suggest");
    setNotice("");
    try {
      const found = await suggest(id);
      const next = { ...saved };
      if (!next.board?.length && !locks.board && found.board?.length === 4) next.board = found.board;
      for (const key of lids) {
        if (!next[key] && !locks[key] && found[key]) next[key] = fitLid(found[key], dimensions);
      }
      commit(next);
      advance(next);
      setNotice(JSON.stringify(saved) === JSON.stringify(next) ? "没有识别到新的对象，请手动标注。" : "已填入识别结果，请核对后保存。");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "预标注失败，请重试。");
    } finally {
      setBusy(undefined);
    }
  }

  async function save(next: boolean) {
    if (badBoard || busy || gesture.current) return;
    setBusy("save");
    setNotice("");
    try {
      await onSave(id, saved, next);
      setBaseline(saved);
      setNotice(complete(saved) ? "标注已保存" : "草稿已保存");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "保存失败，请重试。");
    } finally {
      setBusy(undefined);
    }
  }

  function zoom(factor: number, at = center) {
    if (selected && !gesture.current) setAdjusted(zoomAt(view, clamp(view.scale * factor, fit * 0.5, fit * 12), at));
  }

  function pointerDown(event: PointerEvent<SVGSVGElement>) {
    if (!selected || gesture.current || busy || event.button > 1) return;
    if (event.button === 1) event.preventDefault();
    const local = position(event);
    const at = pixel(local, view);
    const base = { id: event.pointerId, view, at };
    const hit = (event.target as SVGElement).closest<SVGElement>("[data-object]")?.dataset;
    const key = hit?.object as Target | undefined;
    const inFrame = at[0] >= 0 && at[0] < width && at[1] >= 0 && at[1] < height;
    if (event.button === 1 || tool === "pan" || !inFrame || (tool === "pointer" && !key)) {
      gesture.current = { ...base, at: local, action: "pan" };
    } else if (tool === "board" && !locks.board) {
      const points = marks.board?.length === 4 ? [] : marks.board ?? [];
      const next = { ...marks, board: [...points, inside(at, dimensions)] };
      commit(next);
      if (next.board.length === 4) advance(next);
      return;
    } else if ((tool === "blue" || tool === "green") && !locks[tool]) {
      const [x, y] = inside(at, dimensions, 2);
      const circle = { x, y, r: 2 };
      gesture.current = { ...base, action: "radius", key: tool, lid: circle };
      setPreview({ ...saved, [tool]: circle });
    } else if (key) {
      choose(key);
      if (locks[key]) return;
      if (hit?.index !== undefined) gesture.current = { ...base, action: "vertex", index: Number(hit.index) };
      else if (key !== "board" && hit?.resize) gesture.current = { ...base, action: "radius", key, lid: marks[key]! };
      else gesture.current = { ...base, action: "move", key };
    }
    if (gesture.current) event.currentTarget.setPointerCapture(event.pointerId);
  }

  function drag(event: PointerEvent<SVGSVGElement>, end = false) {
    const g = gesture.current;
    if (g?.id !== event.pointerId) return;
    if (end) {
      gesture.current = null;
      setPreview(undefined);
    }
    const local = position(event);
    if (g.action === "pan") {
      setAdjusted({ ...g.view, x: g.view.x + local[0] - g.at[0], y: g.view.y + local[1] - g.at[1] });
      return;
    }
    const p = pixel(local, g.view);
    let next: Marks;
    if (g.action === "vertex") next = corner(saved, g.index, p, dimensions);
    else if (g.action === "move") next = translate(saved, g.key, p[0] - g.at[0], p[1] - g.at[1], dimensions);
    else {
      const r = Math.hypot(p[0] - g.lid.x, p[1] - g.lid.y);
      if (end && r < 2) return;
      next = { ...saved, [g.key]: fitLid({ ...g.lid, r }, dimensions) };
      if (end && tool !== "pointer") advance(next);
    }
    if (end) commit(next);
    else setPreview(next);
  }

  function cancel() {
    gesture.current = null;
    setPreview(undefined);
    setTool("pointer");
  }

  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (!selected || busy || e.defaultPrevented || e.isComposing || e.altKey || (e.target as HTMLElement)?.closest?.("input,select,textarea,dialog,[contenteditable=true]")) return;
    const key = e.key.toLowerCase();
    if (key === "escape") return cancel();
    if (gesture.current) return;
    const command = e.metaKey || e.ctrlKey;
    if (command && key === "z") undo(e.shiftKey ? 1 : -1);
    else if (command && key === "y") undo(1);
    else if (command && key === "s") void save(false);
    else if (command) return;
    else if (key === "enter" && !(e.target as HTMLElement)?.closest?.("button,a")) void save(complete(marks));
    else if (key === "delete" || key === "backspace") remove();
    else if (key === "v" || key === "h") setTool(key === "v" ? "pointer" : "pan");
    else if (key === "1" || key === "2" || key === "3") choose(targets[Number(key) - 1], true);
    else if (key === "0") setAdjusted(undefined);
    else if (key === "=" || key === "+") zoom(1.25);
    else if (key === "-") zoom(0.8);
    else if (key.startsWith("arrow") && !locks[active] && !hidden[active]) {
      const amount = e.shiftKey ? 10 : 1;
      commit(translate(marks, active, (Number(key === "arrowright") - Number(key === "arrowleft")) * amount,
        (Number(key === "arrowdown") - Number(key === "arrowup")) * amount, dimensions));
    } else return;
    e.preventDefault();
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const board = marks.board?.map(p => coordinate(p, view)) ?? [];
  const tip = tool === "board" ? "依次点击板框四角，下一点为" + corners[board.length % 4] + "角"
    : tool === "blue" || tool === "green" ? "从" + names[tool] + "顶盖圆心拖至外沿" : "";
  function toggleAll() {
    setHidden(allHidden ? {} : { board: true, blue: true, green: true });
    if (!allHidden) setTool("pointer");
  }
  const actions = [
    { title: "选择与移动 (V)", icon: MousePointer2, pressed: tool === "pointer", run: () => setTool("pointer") },
    { title: "平移画布 (H)", icon: Hand, pressed: tool === "pan", run: () => setTool("pan") },
    { title: "绘制电路板四角 (1)", icon: VectorPolygon, pressed: tool === "board", run: () => choose("board", true) },
    { title: "绘制蓝色 (2) 或绿色 (3) 电容", icon: CirclePlus, pressed: tool === "blue" || tool === "green",
      run: () => choose(active === "green" || (active === "board" && !!marks.blue) ? "green" : "blue", true) },
    { title: allHidden ? "显示全部" : "隐藏全部", icon: allHidden ? EyeOff : Eye, pressed: false, run: toggleAll },
  ];

  return <div className="le-editor">
    <section className="le-workspace lens-panel" aria-label="图像标注">
      <div className="le-bar">
        <div className="le-file"><ImageIcon size={19} /><strong title={selected?.name}>{selected?.name ?? "暂无图片"}</strong>
          {selected && <span>{width} × {height}</span>}
        </div>
        <div className="le-page">
          <button className="lens-icon" title="上一张" disabled={!!busy || index <= 0} onClick={() => onSelect(samples[index - 1].id)}><ChevronLeft /></button>
          {index + 1} / {samples.length}
          <button className="lens-icon" title="下一张" disabled={!!busy || index >= samples.length - 1} onClick={() => onSelect(samples[index + 1].id)}><ChevronRight /></button>
        </div>
        <div className="le-tools" inert={!selected}>
          <button className="lens-icon" title="撤销 (Ctrl / ⌘ Z)" disabled={!!busy || step === 0} onClick={() => undo(-1)}><Undo2 /></button>
          <button className="lens-icon" title="重做 (Ctrl / ⌘ Shift Z)" disabled={!!busy || step === history.length - 1} onClick={() => undo(1)}><Redo2 /></button>
          <div className="le-zoom">
            <button className="lens-icon" title="缩小 (-)" onClick={() => zoom(0.8)}><Minus /></button>
            <button title="原始大小" onClick={() => zoom(1 / view.scale)}>{selected ? Math.round(view.scale * 100) + "%" : "—"}</button>
            <button className="lens-icon" title="放大 (+)" onClick={() => zoom(1.25)}><Plus /></button>
          </div>
          <button className="lens-icon" title="适应画布 (0)" onClick={() => setAdjusted(undefined)}><Maximize /></button>
          <PhotoExport samples={samples} current={id} disabled={!selected || !!busy} />
        </div>
      </div>
      <div className="le-stage">
        <div className="le-palette" inert={!selected} role="group" aria-label="画布工具">
          {actions.map(({ title, icon: Icon, pressed, run }) =>
            <button key={title} title={title} className="lens-icon" onClick={run} aria-pressed={pressed}><Icon size={20} /></button>)}
        </div>
        <svg ref={canvas} className="le-art" data-tool={selected ? tool : "empty"} role="img" aria-label={!selected ? "空白画布" : tip || "拖动标注或使用方向键调整位置"}
          onPointerDown={pointerDown} onPointerMove={event => drag(event)} onPointerUp={event => drag(event, true)}
          onPointerCancel={cancel} onWheel={event => {
            const bounds = event.currentTarget.getBoundingClientRect();
            zoom(Math.exp(-event.deltaY * 0.002), [event.clientX - bounds.left, event.clientY - bounds.top]);
          }}>
          {selected && <image href={image} x={view.x} y={view.y} width={width * view.scale} height={height * view.scale} />}
          {!hidden.board && board.length > 0 && <g data-object="board" data-locked={!!locks.board}>
            <path d={"M" + board.join("L") + (board.length === 4 ? "Z" : "")} fill="none" stroke={color("board")} strokeWidth={2.5} />
            <path d={"M" + board.join("L") + (board.length === 4 ? "Z" : "")} fill="none" stroke="transparent" strokeWidth="16" />
            <Tag target="board" anchor={board[0]} bounds={size} />
            {board.map(([x, y], i) => <g key={i} data-index={i} data-object="board">
              <circle cx={x} cy={y} r={5} fill={color("board")} stroke="var(--primary-foreground)" strokeWidth="2" />
              <circle cx={x} cy={y} r={11} fill="transparent" />
            </g>)}
          </g>}
          {lids.map(key => {
            const value = marks[key];
            if (!value || hidden[key]) return null;
            const [x, y] = coordinate([value.x, value.y], view);
            const r = value.r * view.scale;
            return <g key={key} data-object={key} data-locked={!!locks[key]}>
              <Tag target={key} anchor={[x + (key === "blue" ? -r : r), y]} bounds={size} />
              <circle cx={x} cy={y} r={r} fill="transparent" stroke={color(key)} strokeWidth={active === key ? 3 : 2.5} />
              <path d={`M${x - 8},${y}h16 M${x},${y - 8}v16`} stroke="var(--primary-foreground)" strokeWidth="2" className="le-cross" />
              {!locks[key] && [[0, -r], [r, 0], [0, r], [-r, 0]].map(([dx, dy], i) =>
                <g key={i} data-object={key} data-resize={i + 1}>
                  <circle cx={x + dx} cy={y + dy} r={active === key ? 4.5 : 3.5} fill="var(--primary-foreground)" stroke={color(key)} strokeWidth="1.5" />
                  <circle cx={x + dx} cy={y + dy} r={Math.min(10, r * 0.6)} fill="transparent" />
                </g>)}
            </g>;
          })}
        </svg>
        {selected && tip && !preview && <p className="le-hint">{tip}</p>}
      </div>
      <div className="le-tray" aria-label="样本列表" inert={!!busy}>
        {!selected && <a className="lens-button" href="#annotate?view=capture"><Plus size={16} />添加照片</a>}
        {samples.map(item => <Thumb sample={item} current={id === item.id} key={item.id} open={onSelect} />)}
      </div>
    </section>

    <aside className="le-inspector lens-panel">
      <div className="le-details" inert={!selected || !!busy}>
        <div className="le-section">
          <div className="le-title">
            <h2>标注对象</h2><span>{targets.filter(k => marks[k]).length}</span>
            <button title={allHidden ? "显示全部对象" : "隐藏全部对象"} className="lens-icon" onClick={toggleAll}>
              {allHidden ? <EyeOff /> : <Eye />}</button>
          </div>
          {targets.map(key => <div key={key} className="le-object" data-active={active === key}>
            <button className="le-item" aria-pressed={active === key} onClick={() => choose(key)}>
              {key === "board" ? <VectorPolygon color={color(key)} /> : <Circle color={color(key)} />}
              {names[key]}{!marks[key] && <small>未标</small>}
            </button>
            <button className="lens-icon" title={(hidden[key] ? "显示" : "隐藏") + names[key]} onClick={() => {
              setHidden({ ...hidden, [key]: !hidden[key] });
              if (tool === key) setTool("pointer");
            }}>
              {hidden[key] ? <EyeOff /> : <Eye />}</button>
            <button className="lens-icon" title={(locks[key] ? "解锁" : "锁定") + names[key]} onClick={() => {
              setLocks({ ...locks, [key]: !locks[key] });
              if (tool === key) setTool("pointer");
            }}>{locks[key] ? <Lock /> : <LockOpen />}</button>
          </div>)}
          {done < 3 && <button className="lens-button le-suggest" disabled={!selected || !targets.some(key => !marks[key] && !locks[key])} onClick={fill}
            title="保留已有标注，只补充缺失的对象"><WandSparkles size={16} />{busy === "suggest" ? "正在识别…" : "智能预标注"}</button>}
        </div>
        <div className="le-section" key={active}>
          <div className="le-title"><h2>对象属性</h2>
            <button className="lens-icon" title={"删除" + names[active] + "标注"} disabled={locks[active] || !marks[active]} onClick={remove}><Trash2 /></button>
          </div>
          {lid && <div className="le-crop">
            <svg viewBox={`${lid.x - 1.3 * lid.r} ${lid.y - 1.3 * lid.r} ${lid.r * 2.6} ${lid.r * 2.6}`} role="img" aria-label="顶盖局部放大">
              <image href={image} width={width} height={height} />
              <circle cx={lid.x} cy={lid.y} r={lid.r} fill="none" vectorEffect="non-scaling-stroke" strokeWidth="2" stroke={color(active)} />
            </svg>
            <div><strong>{names[active]}</strong><p>顶盖圆心</p></div>
          </div>}
          <fieldset disabled={locks[active]} className="le-fields">
            {lid && <>
              <PixelField label="中心 X" value={lid.x} onEdit={x => commit(translate(marks, active, x - lid.x, 0, dimensions))} />
              <PixelField label="中心 Y" value={lid.y} onEdit={y => commit(translate(marks, active, 0, y - lid.y, dimensions))} />
              <PixelField label="半径" value={lid.r} onEdit={r => commit({ ...marks, [active]: fitLid({ ...lid, r }, dimensions) })} />
              <label className="le-occluded"><input type="checkbox" checked={!!lid.occluded} onChange={event => commit({
                ...marks, [active]: { ...lid, occluded: event.target.checked },
              })} />部分遮挡</label>
            </>}
            {active === "board" && marks.board?.map((point, i) => <div className="le-point" key={i}>
              <span>{corners[i]}</span>
              {point.map((v, axis) => <PixelField key={axis} value={v} label={axis ? "Y" : "X"}
                onEdit={n => commit(corner(marks, i, axis ? [point[0], n] : [n, point[1]], dimensions))} />)}
            </div>)}
            {!marks[active] && <p className="le-guide">{active === "board" ? "从左上角起，沿顺时针方向依次点击电路板的四个角。" : "选中电容后，按住顶盖圆心并向外拖动，松开即可完成标注。"}</p>}
            <button className="lens-button le-draw" type="button" onClick={() => choose(active, true)}>
              {active === "board" ? <VectorPolygon size={16} /> : <CirclePlus size={16} />}
              {active === "board" && board.length > 0 && board.length < 4 ? "继续绘制" : marks[active] ? "重新绘制" : "绘制"}{names[active]}
            </button>
          </fieldset>
        </div>
      </div>
      <div className="le-save">
        {notice && <p role="status">{notice}</p>}
        {badBoard ? <p role="alert">板框应为顺时针凸四边形，请调整顶点。</p> :
          <div data-done={done === 3}>{done === 3 && <CheckCircle2 size={18} />}{done === 3 ? "标注完整" : "标注进度"}　{done} / 3
            {dirty && <span>未保存</span>}</div>}
        <button disabled={!!busy || !!badBoard || (!dirty && done !== 3)} className="lens-button primary" onClick={() => save(done === 3)}>
          {busy === "save" ? "保存中…" : done === 3 ? "保存并下一张　→" : "保存草稿"}<CornerDownLeft size={17} /></button>
      </div>
    </aside>
  </div>;
}
