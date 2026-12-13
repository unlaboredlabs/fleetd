export const FIT = { zoom: 1, x: 0, y: 0 };
export type Inspection = typeof FIT;

export function pan(view: Inspection, dx: number, dy: number, extent: { x: number; y: number }): Inspection {
  if (view.zoom === 1) return FIT;
  const limit = (offset: number, span: number) => {
    const edge = (span * (view.zoom - 1)) / 2;
    return Math.max(-edge, Math.min(edge, offset));
  };
  return { zoom: view.zoom, x: limit(view.x + dx, extent.x), y: limit(view.y + dy, extent.y) };
}

export function magnify(view: Inspection, factor: number, x: number, y: number, extent: { x: number; y: number }): Inspection {
  const zoom = Math.max(1, Math.min(4, view.zoom * factor));
  const change = 1 - zoom / view.zoom;
  return pan({ ...view, zoom }, (x - view.x) * change, (y - view.y) * change, extent);
}
