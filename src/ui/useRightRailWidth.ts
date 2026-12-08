import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { clamp } from "../sim/types";

interface RailSizing {
  min: number;
  max?: number;
  storageKey: string;
  viewportBounds(): { initial: number; max: number };
}

export function useRightRailWidth({ min, max = Number.MAX_SAFE_INTEGER, storageKey, viewportBounds }: RailSizing) {
  const [bounds, setBounds] = useState(viewportBounds);
  const [preferredWidth, setPreferredWidth] = useState(() => {
    try {
      const width = Number(window.localStorage.getItem(storageKey));
      if (Number.isInteger(width) && width >= min && width <= max) return width;
    } catch {
      // Use the default width when browser storage is unavailable.
    }
  });
  const drag = useRef<{
    pointer: number;
    x: number;
    startWidth: number;
    preferredWidth?: number;
    width: number;
  } | null>(null);
  const width = clamp(preferredWidth ?? bounds.initial, min, bounds.max);

  useEffect(() => {
    const resize = () => setBounds(viewportBounds());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [viewportBounds]);

  function rememberWidth(next: number) {
    try {
      window.localStorage.setItem(storageKey, String(next));
    } catch {
      // The selected width still applies to the current page.
    }
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    drag.current = { pointer: event.pointerId, x: event.clientX, startWidth: width, preferredWidth, width };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    const next = clamp(Math.round(current.startWidth + current.x - event.clientX), min, bounds.max);
    if (next === current.width) return;
    current.width = next;
    setPreferredWidth(next);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    drag.current = null;
    if (current.width === current.startWidth) setPreferredWidth(current.preferredWidth);
    else rememberWidth(current.width);
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>) {
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = width + 16;
        break;
      case "ArrowRight":
        next = width - 16;
        break;
      case "Home":
        next = min;
        break;
      case "End":
        next = bounds.max;
        break;
      default:
        return;
    }
    event.preventDefault();
    next = clamp(next, min, bounds.max);
    if (next === width) return;
    setPreferredWidth(next);
    rememberWidth(next);
  }

  return {
    width,
    handleProps: {
      role: "separator",
      tabIndex: 0,
      "aria-orientation": "vertical" as const,
      "aria-valuemin": min,
      "aria-valuemax": bounds.max,
      "aria-valuenow": width,
      "aria-valuetext": `${width} 像素`,
      onPointerDown: startDrag,
      onPointerMove: moveDrag,
      onLostPointerCapture: endDrag,
      onKeyDown: resizeWithKeyboard,
    },
  };
}
