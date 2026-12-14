import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { clamp } from "../sim/types";

const positionKey = "iot.xiaozhi.position";
const edge = 8;
type Position = { x: number; y: number };

function readPosition(): Position | null {
  try {
    const value = JSON.parse(localStorage.getItem(positionKey) ?? "null");
    if (Number.isFinite(value?.x) && Number.isFinite(value?.y)) {
      return { x: clamp(value.x), y: clamp(value.y) };
    }
  } catch { /* Storage can be unavailable or contain an older format. */ }
  return null;
}

function bounds(node: HTMLElement) {
  const top = (node.closest(".app")?.querySelector("header.topbar")?.getBoundingClientRect().bottom ?? 0) + edge;
  return {
    top,
    dx: Math.max(1, window.innerWidth - node.offsetWidth - edge * 2),
    dy: Math.max(1, window.innerHeight - top - node.offsetHeight - edge),
  };
}

// Use the free space on each side of the face, including after a size or orientation change.
function placeBubble(bubble: HTMLElement, box: Pick<DOMRect, "left" | "top" | "width" | "height">, top: number) {
  const faceX = box.left + box.width / 2;
  const faceY = box.top + box.height * .34;
  const gap = 18;
  const right = window.innerWidth - box.left - box.width - gap - edge;
  const left = box.left - gap - edge;
  const above = box.top - gap - top;
  const below = window.innerHeight - box.top - box.height - gap - edge;
  const horizontal = Math.max(left, right);
  const vertical = Math.max(above, below);
  const docked = bubble.matches(".quality-result-bubble") && bubble.closest(".app")?.querySelector(".live-inspection-preview");
  const sideways = !(docked && above >= 160) && (horizontal >= 320 || horizontal >= 230 && vertical < 160);
  const side = sideways ? (right >= left ? "right" : "left") : (above >= below ? "above" : "below");
  const available = window.innerHeight - top - edge;
  const limit = sideways ? available : Math.min(available, Math.max(170, vertical));
  bubble.dataset.side = side;
  bubble.style.width = Math.min(500, sideways ? horizontal : window.innerWidth - edge * 2) + "px";
  bubble.style.maxHeight = limit + "px";
  const w = bubble.offsetWidth;
  const h = bubble.offsetHeight;
  const x = sideways ? (side === "right" ? box.left + box.width + gap : box.left - gap - w)
    : clamp(faceX - w / 2, edge, window.innerWidth - w - edge);
  const preferredY = sideways ? faceY - 84 : side === "above" ? box.top - gap - h : box.top + box.height + gap;
  const y = clamp(preferredY, top, window.innerHeight - h - edge);
  bubble.style.left = x - box.left + "px";
  bubble.style.top = y - box.top + "px";
  const tail = sideways ? clamp(faceY - y, 24, h - 24) : clamp(faceX - x, 24, w - 24);
  bubble.style.setProperty("--tail-at", tail + "px");
}

export function useXiaozhiPosition(visible: boolean, bubbleKind: "voice" | "quality" | null) {
  const avatar = useRef<HTMLDivElement>(null);
  const [initial] = useState(readPosition);
  const position = useRef(initial);
  const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number; previous: Position | null } | null>(null);
  const moved = useRef(false);

  function layout() {
    const node = avatar.current;
    if (!node) return;
    const { top, dx, dy } = bounds(node);
    const target = position.current && {
      left: Math.round(edge + dx * position.current.x),
      top: Math.round(top + dy * position.current.y),
      width: node.offsetWidth,
      height: node.offsetHeight,
    };
    node.style.left = target ? target.left + "px" : "";
    node.style.top = target ? target.top + "px" : "";
    for (const bubble of node.querySelectorAll<HTMLElement>(".assistant-float-stack")) {
      placeBubble(bubble, target ?? node.getBoundingClientRect(), top);
    }
  }

  useLayoutEffect(() => {
    const node = avatar.current;
    if (!node) return;
    layout();
    const observer = new ResizeObserver(layout);
    observer.observe(node);
    const header = node.closest(".app")?.querySelector("header.topbar");
    if (header) observer.observe(header);
    node.querySelectorAll(".assistant-float-stack").forEach(element => observer.observe(element));
    window.addEventListener("resize", layout);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", layout);
    };
  }, [visible, bubbleKind]);

  function move(left: number, y: number) {
    const { top, dx, dy } = bounds(avatar.current!);
    // Store fractions of the available travel so both edges survive a resize.
    position.current = { x: clamp((left - edge) / dx), y: clamp((y - top) / dy) };
    layout();
  }

  function save() {
    try {
      if (position.current) localStorage.setItem(positionKey, JSON.stringify(position.current));
      else localStorage.removeItem(positionKey);
    } catch { /* Dragging still works for this visit. */ }
  }

  function onPointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0 || !avatar.current) return;
    const { left, top } = avatar.current.getBoundingClientRect();
    moved.current = false;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left, top, previous: position.current };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!moved.current && Math.hypot(dx, dy) < 5) return;
    moved.current = true;
    avatar.current!.dataset.dragging = "true";
    move(start.left + dx, start.top + dy);
  }

  function endDrag(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    drag.current = null;
    delete avatar.current!.dataset.dragging;
    if (!moved.current) return;
    if (event.type === "pointerup") save();
    else position.current = start.previous;
    layout();
  }

  function onClick(event: MouseEvent<HTMLButtonElement>) {
    if (moved.current && event.detail !== 0) {
      event.preventDefault();
      event.stopPropagation();
    }
    moved.current = false;
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (!avatar.current || drag.current) return;
    const { left, top } = avatar.current.getBoundingClientRect();
    const step = event.shiftKey ? 48 : 12;
    switch (event.key) {
      case "ArrowLeft": move(left - step, top); break;
      case "ArrowRight": move(left + step, top); break;
      case "ArrowUp": move(left, top - step); break;
      case "ArrowDown": move(left, top + step); break;
      case "Home": position.current = null; layout(); break;
      default: return;
    }
    event.preventDefault();
    save();
  }

  return {
    avatar,
    trigger: { onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag, onLostPointerCapture: endDrag, onClick, onKeyDown },
  };
}
