import type { Lid, Marks, Point, Sample } from "./api";

type Size = Pick<Sample, "width" | "height">;
export type Target = "board" | "blue" | "green";
export type View = { scale: number; x: number; y: number };
export const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
export const round = (n: number) => Math.round(n * 10) / 10;

// Only this transform changes with fit, zoom, and pan. Marks stay in source pixels.
export function pixel([x, y]: Point, view: View): Point {
  return [round((x - view.x) / view.scale), round((y - view.y) / view.scale)];
}

export function zoomAt(view: View, scale: number, [x, y]: Point): View {
  const factor = scale / view.scale;
  return { scale, x: x - (x - view.x) * factor, y: y - (y - view.y) * factor };
}

export function inside([x, y]: Point, size: Size, margin = 0): Point {
  return [clamp(x, margin, size.width - 1 - margin), clamp(y, margin, size.height - 1 - margin)];
}

export function fitLid(lid: Lid, size: Size): Lid {
  const [x, y] = inside([lid.x, lid.y], size, 2);
  const r = clamp(round(lid.r), 2, Math.min(x, y, size.width - 1 - x, size.height - 1 - y));
  return { ...lid, x: round(x), y: round(y), r: round(r) };
}

export function translate(marks: Marks, target: Target, dx: number, dy: number, size: Size): Marks {
  if (target === "board") {
    const board = marks.board;
    if (!board?.length) return marks;
    // Constrain the displacement once so dragging to an edge never distorts a board.
    const xs = board.map(p => p[0]), ys = board.map(p => p[1]);
    dx = clamp(dx, -Math.min(...xs), size.width - 1 - Math.max(...xs));
    dy = clamp(dy, -Math.min(...ys), size.height - 1 - Math.max(...ys));
    return { ...marks, board: board.map(([x, y]) => [round(x + dx), round(y + dy)]) };
  }
  const lid = marks[target];
  if (!lid) return marks;
  const [x, y] = inside([lid.x + dx, lid.y + dy], size, lid.r);
  return { ...marks, [target]: { ...lid, x: round(x), y: round(y) } };
}

export function corner(marks: Marks, index: number, point: Point, size: Size): Marks {
  const board = [...marks.board ?? []];
  board[index] = inside(point, size);
  return { ...marks, board };
}

export function validBoard(board: Point[]) {
  // In image coordinates +y points down, so a clockwise turn is positive.
  if (board.length !== 4) return false;
  let twiceArea = 0;
  const convex = board.every(([x, y], index) => {
    const [bx, by] = board[(index + 1) % 4];
    const [cx, cy] = board[(index + 2) % 4];
    twiceArea += x * by - y * bx;
    return (bx - x) * (cy - by) > (by - y) * (cx - bx);
  });
  return convex && twiceArea >= 8;
}

export function complete(marks: Marks) {
  return Boolean(marks.blue && marks.green && marks.board && validBoard(marks.board));
}
