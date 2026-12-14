import type { Pixel, PreviewLocation } from "./api";

// Dampen subpixel noise without trailing a moving workpiece or retaining
// a target that disappeared. Coordinates refer to the downsampled frame.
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
  private edgesUntil = 0;
  private bodies = new Map<Body["id"], { body: Body; until: number }>();

  update(frame: PreviewLocation, until: number, now: number) {
    const last = this.board;
    const corners = frame.boardCornersPx;
    const previous = last?.boardCornersPx;
    const tolerance = Math.max(...frame.imageSizePx) * 0.01;
    if (!last || !previous || now >= this.boardUntil ||
        frame.imageSizePx.some((value, i) => value !== last.imageSizePx[i]) ||
        (corners && (corners.length !== previous.length ||
          corners.some(([x, y], i) => Math.hypot(x - previous[i][0], y - previous[i][1]) > tolerance)))) {
      this.board = undefined;
      this.bodies.clear();
      this.edgesUntil = 0;
    }
    for (const [id, entry] of this.bodies) {
      if (entry.until <= now) this.bodies.delete(id);
    }
    if (corners) {
      const tracked = { ...trackPreview(frame, this.board && {
        ...this.board, capacitors: Array.from(this.bodies.values(), entry => entry.body),
      }) };
      if (tracked.boardVisibleEdgesPx?.length) this.edgesUntil = until;
      else if (now < this.edgesUntil) tracked.boardVisibleEdgesPx = this.board?.boardVisibleEdgesPx;
      this.board = tracked;
      this.boardUntil = until;
      for (const body of tracked.capacitors) this.bodies.set(body.id, { body, until });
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
