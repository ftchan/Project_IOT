import type { Pixel, PreviewLocation } from "./api";

// Learned models return source pixels, while built-in registration uses a
// 960 px long edge. A fallback on the same camera must not reset tracking.
export function previewCoordinates(frame: PreviewLocation): PreviewLocation {
  const [width, height] = frame.imageSizePx;
  const scale = 960 / Math.max(width, height);
  if (scale >= 1) return frame;
  const size: Pixel = [Math.round(width * scale), Math.round(height * scale)];
  const point = ([x, y]: Pixel): Pixel => [x * size[0] / width, y * size[1] / height];
  return {
    ...frame, imageSizePx: size,
    boardCornersPx: frame.boardCornersPx?.map(point) ?? null,
    boardVisibleEdgesPx: frame.boardVisibleEdgesPx?.map(edge => edge.map(point)),
    capacitors: frame.capacitors.map(body => ({
      ...body, centerPx: point(body.centerPx), contourPx: body.contourPx.map(point), pathPx: body.pathPx.map(point),
    })),
  };
}

function smooth(point: Pixel, previous?: Pixel): Pixel {
  if (!previous) return point;
  const dx = point[0] - previous[0];
  const dy = point[1] - previous[1];
  const weight = Math.min(1, 0.3 + Math.hypot(dx, dy) / 12);
  return [previous[0] + weight * dx, previous[1] + weight * dy];
}

function smoothPath(path: Pixel[], previous?: Pixel[]) {
  return path.length === previous?.length ? path.map((p, index) => smooth(p, previous[index])) : path;
}

export function trackPreview(frame: PreviewLocation, last?: PreviewLocation): PreviewLocation {
  if (!frame.boardCornersPx || !last?.boardCornersPx ||
    frame.imageSizePx[0] !== last.imageSizePx[0] || frame.imageSizePx[1] !== last.imageSizePx[1] ||
    Boolean(frame.boardVisibleEdgesPx) !== Boolean(last.boardVisibleEdgesPx)) return frame;

  return {
    ...frame,
    boardCornersPx: smoothPath(frame.boardCornersPx, last.boardCornersPx),
    boardVisibleEdgesPx: frame.boardVisibleEdgesPx?.map((edge, index) =>
      smoothPath(edge, last.boardVisibleEdgesPx?.[index])),
    capacitors: frame.capacitors.map(body => {
      const previous = last.capacitors.find(item => item.id === body.id);
      return {
        ...body,
        centerPx: smooth(body.centerPx, previous?.centerPx),
        contourPx: smoothPath(body.contourPx, previous?.contourPx),
        pathPx: smoothPath(body.pathPx, previous?.pathPx),
      };
    }),
  };
}

type Body = PreviewLocation["capacitors"][number];

// A missed detection can reuse geometry only until the original sample expires.
// Keep each component on its own clock so a visible PCB cannot renew a lost lid.
export const maxAgeMs = 450;
export const sharedPollMs = 125;

// Camera age and LAN polling consume time outside OpenCV. Bound the total
// exposure age independently, even when the host reports fast processing.
export function previewExpired(age: number, processingMs: number | undefined, shared: boolean) {
  if (!shared && processingMs === undefined) return age >= maxAgeMs;
  return age >= maxAgeMs + 2 * sharedPollMs || (processingMs ?? 0) >= maxAgeMs;
}
export const holdMs = 900;

export function displayUntil(sampled: number, received: number) {
  // Bridge one missed poll even when most of the latency budget was spent
  // matching. Never keep geometry more than 1.2 seconds after exposure.
  return Math.min(received + holdMs, sampled + 1200);
}

export class PreviewCadence {
  private misses = 0;

  // Count raw PCB detections before smoothing. U6 boards have no lid marks.
  record(found: boolean) {
    this.misses = found ? 0 : Math.min(3, this.misses + 1);
  }

  delay(elapsedMs: number, retryMs = 0) {
    const interval = this.misses >= 3 ? 500 : 200;
    // Leave CPU time for other work even when one frame exceeds its budget.
    return Math.max(50, retryMs, interval - elapsedMs);
  }
}

export class PreviewTracker {
  private board?: PreviewLocation;
  private boardUntil = 0;
  private boardMisses = 0;
  private edgesUntil = 0;
  private bodies = new Map<Body["id"], { body: Body; until: number; misses: number }>();

  update(frame: PreviewLocation, until: number, now: number) {
    this.boardMisses = frame.boardCornersPx ? 0 : this.boardMisses + 1;
    const last = this.board;
    const corners = frame.boardCornersPx;
    const previous = last?.boardCornersPx;
    const tolerance = Math.max(...frame.imageSizePx) * 0.01;
    if (!last || !previous || this.boardMisses >= 2 || now >= this.boardUntil ||
        frame.imageSizePx.some((value, i) => value !== last.imageSizePx[i]) ||
        (corners && (corners.length !== previous.length ||
          corners.some(([x, y], i) => Math.hypot(x - previous[i][0], y - previous[i][1]) > tolerance)))) {
      this.board = undefined;
      this.bodies.clear();
      this.edgesUntil = 0;
    }
    for (const [id, entry] of this.bodies) {
      // A missing board says nothing about an individual lid.
      if (corners && !frame.capacitors.some(body => body.id === id)) entry.misses++;
      if (entry.until <= now || entry.misses >= 2) this.bodies.delete(id);
    }
    if (corners) {
      const tracked = { ...trackPreview(frame, this.board && {
        ...this.board, capacitors: Array.from(this.bodies.values(), entry => entry.body),
      }) };
      if (tracked.boardVisibleEdgesPx?.length) this.edgesUntil = until;
      else if (now < this.edgesUntil) tracked.boardVisibleEdgesPx = this.board?.boardVisibleEdgesPx;
      this.board = tracked;
      this.boardUntil = until;
      for (const body of tracked.capacitors) this.bodies.set(body.id, { body, until, misses: 0 });
    }
  }

  display(raw: PreviewLocation, now: number) {
    const board = this.board;
    if (!board || this.boardUntil <= now) return { frame: raw, nextExpiry: Infinity };
    const entries = Array.from(this.bodies.values()).filter(entry => entry.until > now);
    const edges = this.edgesUntil > now ? board.boardVisibleEdgesPx : undefined;
    return {
      frame: { ...board, boardVisibleEdgesPx: edges, capacitors: entries.map(entry => entry.body) },
      nextExpiry: Math.min(this.boardUntil, edges ? this.edgesUntil : Infinity, ...entries.map(entry => entry.until)),
    };
  }
}
