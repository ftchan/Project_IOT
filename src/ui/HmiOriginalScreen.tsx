import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import sourceLayout from "../../shared/hmi-layout.json";
import type { PlcReadings } from "../sim/types";
import { missingReading, useHmiReadout, withoutNegativeZero } from "./hmiReadings";

type Range = { min: number; max: number };
type AppearanceRule = Range & { foreColor?: string; backColor?: string; flash: number };
type Point = [x: number, y: number];

type Control = {
  id: string;
  kind: "Button" | "Circle" | "GraphicView" | "IOField" | "Line" | "Rectangle" | "Switch" | "TextField";
  rect: [x: number, y: number, width: number, height: number];
  Text?: string;
  TextOn?: string;
  TextOff?: string;
  BackColor?: string;
  ForeColor?: string;
  BorderColor?: string;
  Color?: string;
  BackFillStyle?: number;
  BorderStyle3D?: boolean;
  EdgeStyle?: number;
  HorizontalAlignment?: number;
  VerticalAlignment?: number;
  LeftMargin?: number;
  RightMargin?: number;
  TopMargin?: number;
  BottomMargin?: number;
  StartStyle?: number;
  LineEndShape?: number;
  LineWidth?: number;
  FormatPattern?: string;
  Mode?: number;
  font?: [family: string, size: string, style: string];
  points?: Point[];
  image?: string;
  address?: string;
  navigate?: number | "previous";
  momentary?: string;
  appearance?: { address: string; rules: AppearanceRule[] };
  visibility?: Range & { address: string; show: boolean };
};

type Screen = { number: number; name: string; background: string; usingTemplate: boolean; controls: Control[] };
type Layout = { width: number; height: number; screens: Screen[]; template: { background: string; controls: Control[] } };
const layout = sourceLayout as unknown as Layout;
const { width: screenWidth, height: screenHeight, template } = layout;
const main = layout.screens[0];
const navigationTop = Math.min(...template.controls.map(control => control.rect[1]));

function read(readings: PlcReadings, address?: string) {
  if (!address) return undefined;
  const bit = readings.io?.[address];
  return bit == null ? readings.registers?.[address] : Number(bit);
}

function inRange(value: number, { min, max }: Range) {
  return value >= min && value <= max;
}

function fieldValue(control: Control, value?: number) {
  if (value == null || !Number.isFinite(value)) return missingReading;
  const fraction = control.FormatPattern?.split(".")[1]?.length ?? 0;
  return withoutNegativeZero(value.toFixed(fraction));
}

function textStyle(control: Control, content?: string): CSSProperties {
  const [family, size, weight] = control.font ?? ["Tahoma", "12", "0"];
  const fontSize = Math.round(Number(size) * 4 / 3);
  const rows = content?.split("\n").length ?? 1;
  const available = control.rect[3] - (control.TopMargin ?? 0) - (control.BottomMargin ?? 0);
  const compactUnit = content === "mm" && control.rect[2] < fontSize * 1.65;
  return {
    fontFamily: family === "SimSun"
      ? 'SimSun, "HMI Latin Fallback", "Songti SC", "Noto Serif CJK SC", serif'
      : 'Tahoma, "Microsoft YaHei", "PingFang SC", Arial, sans-serif',
    fontSize,
    fontWeight: Number(weight) & 1 ? 700 : 400,
    letterSpacing: compactUnit ? "-0.1em" : undefined,
    lineHeight: Math.min(fontSize * 1.12, available / rows) + "px",
    textAlign: control.HorizontalAlignment === 0 ? "left" : control.HorizontalAlignment === 2 ? "right" : "center",
    justifyContent: control.VerticalAlignment === 0 ? "flex-start" : control.VerticalAlignment === 2 ? "flex-end" : "center",
    padding: [control.TopMargin, control.RightMargin, control.BottomMargin, control.LeftMargin].map(value => (value ?? 0) + "px").join(" "),
  };
}

function OriginalLine({ control }: { control: Control }) {
  if (!control.points?.length) return null;
  const arrow = "hmi-arrow-" + control.id;
  const color = control.Color ?? "#000";
  return <svg className="hmi-native-line" width={screenWidth} height={screenHeight} aria-hidden="true">
    {(control.StartStyle || control.LineEndShape) && <defs>
      <marker id={arrow} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="3" markerHeight="3" orient="auto-start-reverse">
        <path d="M 0 0 L 8 4 L 0 8 Z" fill={color} />
      </marker>
    </defs>}
    <polyline
      points={control.points.map(point => point.join(",")).join(" ")}
      fill="none"
      stroke={color}
      strokeWidth={control.LineWidth ?? 1}
      markerStart={control.StartStyle ? "url(#" + arrow + ")" : undefined}
      markerEnd={control.LineEndShape ? "url(#" + arrow + ")" : undefined}
    />
  </svg>;
}

export type HmiNumberField = { address?: string; outputOnly: boolean; text: string; observed?: number; style: CSSProperties };
type RenderNumberField = (field: HmiNumberField) => ReactNode;
type SimulateBit = (address: string, value: boolean) => void;

function OriginalNumber({ text, live, children }: {
  text: string;
  live: boolean;
  children: (display: string, held: boolean) => ReactNode;
}) {
  const { display, held } = useHmiReadout(text, live);
  return children(display, held);
}

const OriginalControl = memo(function OriginalControl({ control, rule, text, on, held, observed, live,
  changePage, returnPage, current, renderNumberField, simulateBit }: {
  control: Control;
  rule?: AppearanceRule;
  text?: string;
  on?: boolean;
  held?: boolean;
  observed?: number;
  live?: boolean;
  changePage?: (page: number) => void;
  returnPage?: () => void;
  current?: boolean;
  renderNumberField?: RenderNumberField;
  simulateBit?: SimulateBit;
}) {
  const { kind, address, appearance, visibility, momentary, navigate } = control;
  if (kind === "Line") return <OriginalLine control={control} />;

  const [left, top, width, height] = control.rect;
  const style: CSSProperties = { left, top, width, height };
  const className = "hmi-native-control";
  if (kind === "GraphicView") {
    return control.image ? <img className={className} style={style} src={import.meta.env.BASE_URL + "hmi/original/" + control.image} alt="" draggable={false} /> : null;
  }

  style.backgroundColor = rule?.backColor ?? control.BackColor;
  style.color = rule?.foreColor ?? control.ForeColor;
  style.borderColor = control.BorderColor;

  if (kind === "TextField" && control.BackFillStyle === 0) style.backgroundColor = "transparent";
  if (text != null) Object.assign(style, textStyle(control, text));

  const signal = address ?? momentary ?? appearance?.address ?? visibility?.address;
  const props = {
    className,
    style,
    "data-kind": kind,
    "data-edge": control.BorderStyle3D ? "inset" : control.EdgeStyle === 1 ? "outline" : undefined,
    "data-flash": rule?.flash || undefined,
    "data-address": signal,
    "data-held": held || undefined,
    title: signal ?? (kind === "IOField" ? "原工程未绑定变量" : undefined),
  };
  if (kind === "IOField" && renderNumberField) {
    return <OriginalNumber text={text ?? missingReading} live={Boolean(live)}>{(display, cached) => (
      <div {...props} data-last-reading={cached || undefined} style={{ ...style, padding: 0 }}>
        {renderNumberField({ address, outputOnly: control.Mode === 0, text: display, observed, style })}
      </div>
    )}</OriginalNumber>;
  }
  const action = typeof navigate === "number" && changePage ? () => changePage(navigate) : returnPage;
  if (action) return <button type="button" {...props} onClick={action} aria-current={current ? "page" : undefined}>{text}</button>;
  if (kind === "Switch" && address && simulateBit) {
    return <button type="button" {...props} aria-pressed={Boolean(on)} onClick={() => simulateBit(address, !on)}>{text}</button>;
  }
  if (kind === "Button" && momentary && simulateBit) {
    const release = () => simulateBit(momentary, false);
    return <button type="button" {...props}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        simulateBit(momentary, true);
      }}
      onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release} onBlur={release}
      onKeyDown={event => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat) simulateBit(momentary, true);
        }
      }}
      onKeyUp={event => {
        if (event.key === " " || event.key === "Enter") { event.preventDefault(); release(); }
      }}>{text}</button>;
  }
  if (kind === "Button" || kind === "Switch") {
    return <button type="button" {...props} disabled aria-pressed={kind === "Switch" ? on : undefined}>{text}</button>;
  }
  return <div {...props}>{text}</div>;
});

export function HmiOriginalScreen({ number, readings, changePage, returnPage, expanded, live, renderNumberField, simulateBit }: {
  number: number;
  readings: PlcReadings;
  changePage: (page: number) => void;
  returnPage: () => void;
  expanded: boolean;
  live: boolean;
  renderNumberField: RenderNumberField;
  simulateBit?: SimulateBit;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const screen = layout.screens.find(item => item.number === number) ?? main;

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const fit = (width: number) => setScale(width / screenWidth);
    fit(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => fit(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return <div className="hmi-native-viewport" data-expanded={expanded || undefined} ref={viewport}
    style={{ height: screenHeight * scale }}>
    <div className="hmi-native-screen" role="group" aria-label={screen.name}
      style={{ width: screenWidth, height: screenHeight, backgroundColor: screen.background, transform: "scale(" + scale + ")" }}>
      {screen.controls.map(renderControl)}
      {screen.usingTemplate && <nav className="hmi-native-navigation" aria-label="触摸屏导航">
        <div aria-hidden="true" className="hmi-native-navigation-bg" style={{ top: navigationTop, backgroundColor: template.background }} />
        {template.controls.map(renderControl)}
      </nav>}
    </div>
  </div>;

  function renderControl(control: Control) {
    const { address, appearance, kind, momentary, navigate, visibility } = control;
    if (visibility && inRange(read(readings, visibility.address) ?? 0, visibility) !== visibility.show) return null;
    const appearanceValue = read(readings, appearance?.address);
    const rule = appearanceValue == null ? undefined : appearance?.rules.find(candidate => inRange(appearanceValue, candidate));
    const value = read(readings, address);
    const state = value ?? appearanceValue;
    const numeric = kind === "IOField";
    const text = numeric ? fieldValue(control, value)
      : kind === "Switch" && (address || appearance) && state == null ? missingReading
      : kind === "Button" || kind === "Switch" ? (state ? control.TextOn : control.TextOff) ?? control.TextOn
      : control.Text;
    return <OriginalControl key={control.id} control={control} rule={rule} text={text}
      on={kind === "Switch" && state != null ? Boolean(state) : undefined}
      held={momentary ? read(readings, momentary) === 1 : undefined}
      observed={numeric && control.Mode !== 0 && address && (live || simulateBit) ? readings.registers?.[address] : undefined}
      live={numeric ? live : undefined} renderNumberField={numeric ? renderNumberField : undefined}
      current={typeof navigate === "number" && navigate === number}
      changePage={typeof navigate === "number" ? changePage : undefined}
      returnPage={navigate === "previous" ? returnPage : undefined}
      simulateBit={kind === "Switch" || momentary ? simulateBit : undefined} />;
  }
}
