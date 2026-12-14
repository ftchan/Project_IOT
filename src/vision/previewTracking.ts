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
