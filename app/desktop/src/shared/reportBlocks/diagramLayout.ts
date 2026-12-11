// A diagram's layout from its nodes and edges alone: a small layered (Sugiyama-style) layout. Agents never give
// coordinates. Each group is a band of its own, stacked in the groups' order; inside a band, nodes take ranks along
// the flow (left to right, or top to bottom when the report is too narrow) by the longest path to them, and nodes of
// one rank are ordered to cross fewer edges (barycenter sweeps). An edge between bands keeps its rank where it can,
// so a hand-off from one band to the next runs straight down. Cycles are broken for ranking only; the edge is still
// drawn the way it was given.
//
// The caller measures text (`nodeSize`, `labelSize`); this returns boxes, SVG path strings for edges and arrowheads,
// and label boxes. Plain code: the desktop and the phone both run it.

import type { DiagramEdge, DiagramGroup, DiagramNode, ReportDiagram } from "./spec";

export type DiagramDirection = "right" | "down";

export interface Size {
  readonly w: number;
  readonly h: number;
}

export interface DiagramLayoutOptions {
  readonly direction: DiagramDirection;
  /** A node's box before layout: its words and padding. Boxes of a column (or of the whole diagram, going down) share the widest's width. */
  readonly nodeSize: (node: DiagramNode) => Size;
  /** An edge label's box. */
  readonly labelSize: (text: string) => Size;
  readonly rankGap?: number;
  readonly orderGap?: number;
  readonly bandGap?: number;
  /** Room above a labelled band for its label. */
  readonly bandLabel?: number;
}

export interface PlacedNode {
  readonly node: DiagramNode;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PlacedLabel {
  readonly text: string;
  /** The label box's centre. */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PlacedEdge {
  readonly edge: DiagramEdge;
  /** The line, ending where the arrowhead starts. */
  readonly path: string;
  /** A closed triangle, its tip on the target's edge. */
  readonly arrow: string;
  readonly label?: PlacedLabel;
}

export interface PlacedGroup {
  readonly group: DiagramGroup;
  /** The band's box: its label sits at the top-left, above `y`. */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly labelY: number;
}

export interface DiagramLayout {
  readonly direction: DiagramDirection;
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly PlacedNode[];
  readonly edges: readonly PlacedEdge[];
  readonly groups: readonly PlacedGroup[];
}

const ARROW = 7;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Bands in order: the declared groups, with ungrouped nodes a band of their own (first if the first node has none). */
function bandsOf(d: ReportDiagram): { bands: (DiagramGroup | undefined)[]; band: number[] } {
  const bands: (DiagramGroup | undefined)[] = [...d.groups];
  if (d.nodes.some((n) => n.group === undefined)) {
    if (d.nodes[0]?.group === undefined) bands.unshift(undefined);
    else bands.push(undefined);
  }
  const band = d.nodes.map((n) => bands.findIndex((g) => g?.id === n.group));
  return { bands, band };
}

/**
 * Each edge as the ranking reads it. Edges are taken in the order given, and one that would close a cycle with those
 * before it is reversed: the flow is usually written first, its feedback after.
 */
function acyclic(n: number, edges: readonly [number, number][]): [number, number][] {
  const outOf: number[][] = Array.from({ length: n }, () => []);
  const reaches = (from: number, to: number): boolean => {
    const seen = new Array<boolean>(n).fill(false);
    const stack = [from];
    while (stack.length > 0) {
      const u = stack.pop() ?? 0;
      if (u === to) return true;
      if (seen[u] === true) continue;
      seen[u] = true;
      for (const v of outOf[u] ?? []) stack.push(v);
    }
    return false;
  };
  return edges.map(([u, v]): [number, number] => {
    const pair: [number, number] = reaches(v, u) ? [v, u] : [u, v];
    outOf[pair[0]]?.push(pair[1]);
    return pair;
  });
}

function ranks(n: number, dag: readonly [number, number][], band: readonly number[]): number[] {
  const w = (u: number, v: number) => (band[u] === band[v] ? 1 : 0);
  const indeg = new Array<number>(n).fill(0);
  const outOf: number[][] = Array.from({ length: n }, () => []);
  for (const [u, v] of dag) {
    indeg[v] = (indeg[v] ?? 0) + 1;
    outOf[u]?.push(v);
  }
  const order: number[] = [];
  const queue: number[] = [];
  for (let u = 0; u < n; u++) if (indeg[u] === 0) queue.push(u);
  while (queue.length > 0) {
    const u = queue.shift() ?? 0;
    order.push(u);
    for (const v of outOf[u] ?? []) {
      indeg[v] = (indeg[v] ?? 0) - 1;
      if (indeg[v] === 0) queue.push(v);
    }
  }
  const rank = new Array<number>(n).fill(0);
  for (const u of order) for (const v of outOf[u] ?? []) rank[v] = Math.max(rank[v] ?? 0, (rank[u] ?? 0) + w(u, v));
  // A node sits just before its nearest successor, not as far left as it may: a source joins the flow where it feeds
  // it, and a hand-off to another band lines up above (or below) what it hands to.
  for (let i = order.length - 1; i >= 0; i--) {
    const u = order[i] ?? 0;
    const outs = outOf[u] ?? [];
    if (outs.length === 0) continue;
    rank[u] = Math.max(rank[u] ?? 0, Math.min(...outs.map((v) => (rank[v] ?? 0) - w(u, v))));
  }
  const lo = Math.min(...rank);
  return rank.map((r) => r - lo);
}

/** Nodes of each band and rank, ordered by barycenter sweeps. */
function orders(n: number, rank: readonly number[], band: readonly number[], edges: readonly [number, number][]): Map<string, number[]> {
  const key = (b: number, r: number) => `${String(b)}:${String(r)}`;
  const cells = new Map<string, number[]>();
  for (let u = 0; u < n; u++) {
    const k = key(band[u] ?? 0, rank[u] ?? 0);
    const cell = cells.get(k) ?? [];
    cell.push(u);
    cells.set(k, cell);
  }
  const pos = new Array<number>(n).fill(0);
  const index = () => cells.forEach((cell) => cell.forEach((u, i) => (pos[u] = i)));
  index();
  const near: number[][] = Array.from({ length: n }, () => []);
  for (const [u, v] of edges) {
    if (band[u] !== band[v]) continue;
    near[u]?.push(v);
    near[v]?.push(u);
  }
  const maxRank = Math.max(0, ...rank);
  for (let sweep = 0; sweep < 8; sweep++) {
    const down = sweep % 2 === 0;
    for (let step = 0; step <= maxRank; step++) {
      const r = down ? step : maxRank - step;
      cells.forEach((cell, k) => {
        if (!k.endsWith(`:${String(r)}`) || cell.length < 2) return;
        const keyed = cell.map((u, i) => {
          const from = (near[u] ?? []).filter((v) => (down ? (rank[v] ?? 0) < r : (rank[v] ?? 0) > r));
          return { u, i, b: from.length === 0 ? i : from.reduce((s, v) => s + (pos[v] ?? 0), 0) / from.length };
        });
        keyed.sort((a, b) => a.b - b.b || a.i - b.i);
        cells.set(
          k,
          keyed.map((x) => x.u),
        );
      });
      index();
    }
  }
  return cells;
}

type Side = "left" | "right" | "top" | "bottom";

const fmt = (v: number) => (Math.round(v * 10) / 10).toString();

interface Point {
  x: number;
  y: number;
}

/** Room between the boxes a detour passes and its lane. */
const LANE = 20;

const DIR: Record<Side, Point> = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 } };

/** An edge's cubic from its port `p0` to the arrowhead's tip: the line ends where the arrowhead starts. */
function curve(p0: Point, s0: Side, tip: Point, s1: Side): [Point, Point, Point, Point] {
  const d0 = DIR[s0];
  const d1 = DIR[s1];
  const p3 = { x: tip.x + d1.x * ARROW, y: tip.y + d1.y * ARROW };
  const span = Math.max(24, Math.abs(d0.x !== 0 ? p3.x - p0.x : p3.y - p0.y) * 0.5, s0 === s1 ? 36 : 0);
  return [p0, { x: p0.x + d0.x * span, y: p0.y + d0.y * span }, { x: p3.x + d1.x * span, y: p3.y + d1.y * span }, p3];
}

/** Whether the curve passes through `b`, a little inside its border. */
function hits(c: readonly [Point, Point, Point, Point], b: Box): boolean {
  const [p0, p1, p2, p3] = c;
  for (let k = 1; k < 32; k++) {
    const t = k / 32;
    const m = 1 - t;
    const x = m * m * m * p0.x + 3 * m * m * t * p1.x + 3 * m * t * t * p2.x + t * t * t * p3.x;
    const y = m * m * m * p0.y + 3 * m * m * t * p1.y + 3 * m * t * t * p2.y + t * t * t * p3.y;
    if (x > b.x + 2 && x < b.x + b.w - 2 && y > b.y + 2 && y < b.y + b.h - 2) return true;
  }
  return false;
}

/** Whether the straight, upright or level segment `p`–`q` passes through `b`, a little inside its border. */
function crosses(p: Point, q: Point, b: Box): boolean {
  return Math.max(p.x, q.x) > b.x + 2 && Math.min(p.x, q.x) < b.x + b.w - 2 && Math.max(p.y, q.y) > b.y + 2 && Math.min(p.y, q.y) < b.y + b.h - 2;
}

/** A path through `points` with its corners rounded. */
function rounded(points: readonly Point[], r: number): string {
  let path = `M${fmt(points[0]?.x ?? 0)},${fmt(points[0]?.y ?? 0)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1] ?? { x: 0, y: 0 };
    const at = points[i] ?? { x: 0, y: 0 };
    const next = points[i + 1] ?? { x: 0, y: 0 };
    const into = Math.hypot(at.x - prev.x, at.y - prev.y);
    const out = Math.hypot(next.x - at.x, next.y - at.y);
    const k = Math.min(r, into / 2, out / 2);
    const a = { x: at.x - ((at.x - prev.x) / (into || 1)) * k, y: at.y - ((at.y - prev.y) / (into || 1)) * k };
    const b = { x: at.x + ((next.x - at.x) / (out || 1)) * k, y: at.y + ((next.y - at.y) / (out || 1)) * k };
    path += `L${fmt(a.x)},${fmt(a.y)}Q${fmt(at.x)},${fmt(at.y)} ${fmt(b.x)},${fmt(b.y)}`;
  }
  const last = points[points.length - 1] ?? { x: 0, y: 0 };
  return `${path}L${fmt(last.x)},${fmt(last.y)}`;
}

/** Lays `d` out. Deterministic: the same diagram and sizes always give the same picture. */
export function layoutDiagram(d: ReportDiagram, o: DiagramLayoutOptions): DiagramLayout {
  const right = o.direction === "right";
  const rankGap = o.rankGap ?? (right ? 48 : 40);
  const orderGap = o.orderGap ?? 16;
  const bandGap = o.bandGap ?? 32;
  const bandLabel = o.bandLabel ?? 24;
  const n = d.nodes.length;
  const idx = new Map(d.nodes.map((node, i) => [node.id, i]));
  const pairs = d.edges.map((e): [number, number] => [idx.get(e.from) ?? 0, idx.get(e.to) ?? 0]);
  const { bands, band } = bandsOf(d);
  const dag = acyclic(n, pairs);
  const rank = ranks(n, dag, band);
  const cells = orders(n, rank, band, dag);
  const maxRank = Math.max(0, ...rank);
  const cell = (b: number, r: number) => cells.get(`${String(b)}:${String(r)}`) ?? [];

  // Box sizes: one height for all; one width per column going right, one for all going down.
  const raw = d.nodes.map((node) => o.nodeSize(node));
  const h = Math.max(...raw.map((s) => s.h));
  const colW = Array.from({ length: maxRank + 1 }, (_, r) => Math.max(0, ...raw.filter((_, u) => rank[u] === r).map((s) => s.w)));
  const allW = Math.max(...raw.map((s) => s.w));
  const boxW = (u: number) => (right ? (colW[rank[u] ?? 0] ?? allW) : allW);

  // Gaps between ranks wide enough for the labels of the edges that cross them.
  const labels = d.edges.map((e) => (e.label === undefined ? undefined : o.labelSize(e.label)));
  const gapAfter = Array.from({ length: maxRank + 1 }, () => rankGap);
  d.edges.forEach((_, i) => {
    const l = labels[i];
    const [u, v] = pairs[i] ?? [0, 0];
    const a = Math.min(rank[u] ?? 0, rank[v] ?? 0);
    const b = Math.max(rank[u] ?? 0, rank[v] ?? 0);
    if (l === undefined || b !== a + 1 || band[u] !== band[v]) return;
    gapAfter[a] = Math.max(gapAfter[a] ?? rankGap, (right ? l.w : l.h) + (right ? 28 : 20));
  });
  // Between bands, room for a label beside a hand-off running down.
  let crossLabel = 0;
  d.edges.forEach((_, i) => {
    const [u, v] = pairs[i] ?? [0, 0];
    if (band[u] !== band[v]) crossLabel = Math.max(crossLabel, (labels[i]?.h ?? 0) + 16);
  });
  const between = Math.max(bandGap, crossLabel);

  const box: Box[] = d.nodes.map(() => ({ x: 0, y: 0, w: 0, h }));
  const groups: PlacedGroup[] = [];
  /** Each group's band, beside `groups`. */
  const groupBand: number[] = [];
  /** Where each band starts, its label included. */
  const bandAt: number[] = [];
  let cursor = 0;
  let width = 0;

  if (right) {
    const colX: number[] = [];
    let x = 0;
    for (let r = 0; r <= maxRank; r++) {
      colX.push(x);
      x += (colW[r] ?? 0) + (r < maxRank ? (gapAfter[r] ?? rankGap) : 0);
    }
    width = x;
    bands.forEach((g, b) => {
      const labelY = cursor;
      bandAt.push(cursor);
      if (g !== undefined) cursor += bandLabel;
      const top = cursor;
      const stack = (k: number) => k * h + Math.max(0, k - 1) * orderGap;
      let bandH = 0;
      for (let r = 0; r <= maxRank; r++) bandH = Math.max(bandH, stack(cell(b, r).length));
      // Stack each cell, then centre it on its placed neighbours so chains run straight.
      for (let r = 0; r <= maxRank; r++) {
        cell(b, r).forEach((u, i) => {
          const bx = box[u];
          if (bx === undefined) return;
          bx.w = boxW(u);
          bx.x = (colX[r] ?? 0) + ((colW[r] ?? 0) - bx.w) / 2;
          bx.y = top + i * (h + orderGap);
        });
      }
      for (let r = 0; r <= maxRank; r++) {
        const members = cell(b, r);
        if (members.length === 0) continue;
        const centres = members.flatMap((u) =>
          pairs.flatMap(([p, q]) => {
            const other = p === u ? q : q === u ? p : -1;
            if (other < 0 || band[other] !== b || rank[other] === r) return [];
            const ob = box[other];
            return ob === undefined ? [] : [ob.y + h / 2];
          }),
        );
        if (centres.length === 0) continue;
        const want = centres.reduce((s, c) => s + c, 0) / centres.length;
        const sh = stack(members.length);
        const start = Math.min(Math.max(want - sh / 2, top), top + bandH - sh);
        members.forEach((u, i) => {
          const bx = box[u];
          if (bx !== undefined) bx.y = start + i * (h + orderGap);
        });
      }
      if (g !== undefined) {
        groups.push({ group: g, x: 0, y: top, w: width, h: bandH, labelY });
        groupBand.push(b);
      }
      cursor = top + bandH + (b < bands.length - 1 ? between : 0);
    });
  } else {
    const rows: { b: number; r: number; y: number }[] = [];
    let bandWidths: number[] = [];
    bands.forEach((g, b) => {
      const labelY = cursor;
      bandAt.push(cursor);
      if (g !== undefined) cursor += bandLabel;
      const top = cursor;
      const present: number[] = [];
      for (let r = 0; r <= maxRank; r++) if (cell(b, r).length > 0) present.push(r);
      present.forEach((r, i) => {
        rows.push({ b, r, y: cursor });
        cursor += h + (i < present.length - 1 ? (gapAfter[r] ?? rankGap) : 0);
      });
      const bw = Math.max(0, ...present.map((r) => cell(b, r).length * allW + (cell(b, r).length - 1) * orderGap));
      bandWidths = [...bandWidths, bw];
      if (g !== undefined) {
        groups.push({ group: g, x: 0, y: top, w: 0, h: cursor - top, labelY });
        groupBand.push(b);
      }
      cursor += b < bands.length - 1 ? between : 0;
    });
    width = Math.max(0, ...bandWidths);
    for (const row of rows) {
      const members = cell(row.b, row.r);
      const rowW = members.length * allW + (members.length - 1) * orderGap;
      members.forEach((u, i) => {
        const bx = box[u];
        if (bx === undefined) return;
        bx.w = allW;
        bx.x = (width - rowW) / 2 + i * (allW + orderGap);
        bx.y = row.y;
      });
    }
    groups.forEach((g, i) => (groups[i] = { ...g, w: width }));
  }
  // Edges: which side each leaves and enters by, then the ports spread along each side.
  const at = (u: number, side: Side, off: number) => {
    const b = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
    switch (side) {
      case "left":
        return { x: b.x, y: b.y + b.h / 2 + off };
      case "right":
        return { x: b.x + b.w, y: b.y + b.h / 2 + off };
      case "top":
        return { x: b.x + b.w / 2 + off, y: b.y };
      case "bottom":
        return { x: b.x + b.w / 2 + off, y: b.y + b.h };
    }
  };
  const dir = DIR;

  // An edge whose curve would cut through another box runs around them instead, in a lane past the far side of the
  // boxes it passes (below going right, right going down): a box a line passes through reads as a step it doesn't
  // take. Each end reaches the lane straight from its box's far side when no box stands in the way, else through the
  // gap beside its rank, where no box sits.
  const detours = new Map<number, { lane: number; low: number; out: boolean; into: boolean; gapOut: number; gapIn: number }>();
  const sideOf = (u: number, v: number): [Side, Side] => {
    const a = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
    const b = box[v] ?? { x: 0, y: 0, w: 0, h: 0 };
    if (right) {
      if (b.x >= a.x + a.w) return ["right", "left"];
      if (b.x + b.w <= a.x && Math.abs(b.y - a.y) < 1) return ["left", "right"];
      if (b.y >= a.y + a.h) return ["bottom", "top"];
      if (b.y + b.h <= a.y) return ["top", "bottom"];
      return ["bottom", "bottom"];
    }
    if (b.y >= a.y + a.h) return ["bottom", "top"];
    if (b.x >= a.x + a.w) return ["right", "left"];
    if (b.x + b.w <= a.x) return ["left", "right"];
    return ["right", "right"];
  };
  const direct = pairs.map(([u, v], i): [Side, Side] => {
    const s = sideOf(u, v);
    if (u === v) return s;
    const c = curve(at(u, s[0], 0), s[0], at(v, s[1], 0), s[1]);
    if (!box.some((o, k) => k !== u && k !== v && hits(c, o))) return s;
    const a = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
    const b = box[v] ?? { x: 0, y: 0, w: 0, h: 0 };
    const lo = right ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
    const hi = right ? Math.max(a.x + a.w, b.x + b.w) : Math.max(a.y + a.h, b.y + b.h);
    // Going right, bands stack downward: the lane stays under the bands the edge joins, not under every one below.
    const first = Math.min(band[u] ?? 0, band[v] ?? 0);
    const low = Math.max(band[u] ?? 0, band[v] ?? 0);
    const across = box.filter((o, k) =>
      right ? o.x < hi && o.x + o.w > lo && (band[k] ?? 0) >= first && (band[k] ?? 0) <= low : o.y < hi && o.y + o.h > lo,
    );
    detours.set(i, { lane: Math.max(...across.map((o) => (right ? o.y + o.h : o.x + o.w))) + LANE, low, out: false, into: false, gapOut: 0, gapIn: 0 });
    return s;
  });
  // Detours sharing a lane or a gap run side by side, 8px apart, so none hides another; the one starting further from
  // the lane takes the outside, so they nest rather than cross.
  const taken = new Map<string, number>();
  const slot = (key: string) => {
    const k = taken.get(key) ?? 0;
    taken.set(key, k + 1);
    return Math.min(2, k) * 8;
  };
  const nested = [...detours.keys()].sort((i, j) => {
    const from = (e: number) => box[pairs[e]?.[0] ?? 0] ?? { x: 0, y: 0 };
    return (right ? from(j).y - from(i).y : from(j).x - from(i).x) || i - j;
  });
  for (const i of nested) {
    const t = detours.get(i);
    if (t !== undefined) t.lane += slot(`lane:${String(Math.round(t.lane))}`);
  }
  // A lane, and its label under it, may need more room than the gap to the next band: push the bands below down.
  if (right) {
    for (let b = 0; b < bands.length - 1; b++) {
      let need = -Infinity;
      detours.forEach((t, i) => {
        if (t.low === b) need = Math.max(need, t.lane + (labels[i] === undefined ? 0 : 4 + labels[i].h) + 8);
      });
      const delta = need - (bandAt[b + 1] ?? Infinity);
      if (!(delta > 0)) continue;
      box.forEach((o, k) => {
        if ((band[k] ?? 0) > b) o.y += delta;
      });
      groups.forEach((g, j) => {
        if ((groupBand[j] ?? 0) > b) groups[j] = { ...g, y: g.y + delta, labelY: g.labelY + delta };
      });
      detours.forEach((t) => {
        if (t.low > b) t.lane += delta;
      });
      for (let k = b + 1; k < bandAt.length; k++) bandAt[k] = (bandAt[k] ?? 0) + delta;
      cursor += delta;
    }
  }
  const height = cursor;
  const blocks = (p: Point, q: Point, skip: number) => box.some((o, k) => k !== skip && crosses(p, q, o));
  const sides = pairs.map(([u, v], i): [Side, Side] => {
    const t = detours.get(i);
    if (t === undefined) return direct[i] ?? ["right", "left"];
    const a = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
    const b = box[v] ?? { x: 0, y: 0, w: 0, h: 0 };
    if (right) {
      t.out = blocks({ x: a.x + a.w / 2, y: a.y + a.h }, { x: a.x + a.w / 2, y: t.lane }, u);
      t.into = blocks({ x: b.x + b.w / 2, y: t.lane }, { x: b.x + b.w / 2, y: b.y + b.h }, v);
      return [t.out ? "right" : "bottom", t.into ? "left" : "bottom"];
    }
    t.out = blocks({ x: a.x + a.w, y: a.y + a.h / 2 }, { x: t.lane, y: a.y + a.h / 2 }, u);
    t.into = blocks({ x: t.lane, y: b.y + b.h / 2 }, { x: b.x + b.w, y: b.y + b.h / 2 }, v);
    return [t.out ? "bottom" : "right", t.into ? "top" : "right"];
  });
  for (const i of nested) {
    const t = detours.get(i);
    const [u, v] = pairs[i] ?? [0, 0];
    const a = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
    const b = box[v] ?? { x: 0, y: 0, w: 0, h: 0 };
    if (t === undefined) continue;
    if (t.out) t.gapOut = slot(`gap:${String(Math.round(right ? a.x + a.w + rankGap / 2 : a.y + a.h + rankGap / 2))}`);
    if (t.into) t.gapIn = -slot(`gap:${String(Math.round(right ? b.x - rankGap / 2 : b.y - rankGap / 2))}`);
  }
  const centre = (u: number) => {
    const b = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
    return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  };
  const ports = new Map<string, { edge: number; end: 0 | 1; along: number }[]>();
  pairs.forEach(([u, v], i) => {
    const [s0, s1] = sides[i] ?? ["right", "left"];
    for (const [node, side, end, other] of [
      [u, s0, 0, v],
      [v, s1, 1, u],
    ] as const) {
      const c = centre(other);
      const k = `${String(node)}:${side}`;
      const list = ports.get(k) ?? [];
      // A detour through a gap heads for its lane: it takes the side's port nearest it, crossing none of its siblings.
      const lane = detours.get(i)?.lane;
      const across = side === "left" || side === "right";
      list.push({ edge: i, end, along: lane !== undefined && across === right ? lane : across ? c.y : c.x });
      ports.set(k, list);
    }
  });
  const offset = new Map<string, number>();
  ports.forEach((list, k) => {
    const [node, side] = k.split(":") as [string, Side];
    const b = box[Number(node)] ?? { w: 0, h: 0 };
    const len = side === "left" || side === "right" ? b.h : b.w;
    list.sort((p, q) => p.along - q.along || p.edge - q.edge);
    const step = list.length < 2 ? 0 : Math.min(side === "left" || side === "right" ? 12 : 28, (len * 0.6) / (list.length - 1));
    list.forEach((p, i) => offset.set(`${String(p.edge)}:${String(p.end)}`, (i - (list.length - 1) / 2) * step));
  });

  // Each edge, and every point it reaches: its corners or its curve's handles, its arrowhead, its label's corners.
  const place = () =>
    d.edges.map((edge, i): { placed: PlacedEdge; reach: Point[] } => {
      const [u, v] = pairs[i] ?? [0, 0];
      const [s0, s1] = sides[i] ?? ["right", "left"];
      const p0 = at(u, s0, offset.get(`${String(i)}:0`) ?? 0);
      const tip = at(v, s1, offset.get(`${String(i)}:1`) ?? 0);
      const d0 = dir[s0];
      const d1 = dir[s1];
      const [, p1, p2, p3] = curve(p0, s0, tip, s1);
      const t = detours.get(i);
      const from = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
      const to = box[v] ?? { x: 0, y: 0, w: 0, h: 0 };
      // A detour's corners: out of the source (through the gap past its rank when blocked), along the lane, and in.
      const route =
        t === undefined
          ? []
          : right
            ? [
                ...(t.out ? [p0, { x: from.x + from.w + rankGap / 2 + t.gapOut, y: p0.y }] : [p0]),
                { x: t.out ? from.x + from.w + rankGap / 2 + t.gapOut : p0.x, y: t.lane },
                { x: t.into ? to.x - rankGap / 2 + t.gapIn : p3.x, y: t.lane },
                ...(t.into ? [{ x: to.x - rankGap / 2 + t.gapIn, y: p3.y }, p3] : [p3]),
              ]
            : [
                ...(t.out ? [p0, { x: p0.x, y: from.y + from.h + rankGap / 2 + t.gapOut }] : [p0]),
                { x: t.lane, y: t.out ? from.y + from.h + rankGap / 2 + t.gapOut : p0.y },
                { x: t.lane, y: t.into ? to.y - rankGap / 2 + t.gapIn : p3.y },
                ...(t.into ? [{ x: p3.x, y: to.y - rankGap / 2 + t.gapIn }, p3] : [p3]),
              ];
      const along = route.findIndex((p) => (right ? p.y === t?.lane : p.x === t?.lane));
      const l0 = route[along] ?? p0;
      const l1 = route[along + 1] ?? p3;
      const straight = (Math.abs(p0.y - p3.y) < 0.5 && d0.y === 0 && d1.y === 0) || (Math.abs(p0.x - p3.x) < 0.5 && d0.x === 0 && d1.x === 0);
      const path =
        t !== undefined
          ? rounded(route, 10)
          : straight
            ? `M${fmt(p0.x)},${fmt(p0.y)}L${fmt(p3.x)},${fmt(p3.y)}`
            : `M${fmt(p0.x)},${fmt(p0.y)}C${fmt(p1.x)},${fmt(p1.y)} ${fmt(p2.x)},${fmt(p2.y)} ${fmt(p3.x)},${fmt(p3.y)}`;
      // The arrowhead points into the target, against its side's outward direction.
      const ax = -d1.x;
      const ay = -d1.y;
      const wing = 4;
      const arrow = `M${fmt(tip.x)},${fmt(tip.y)}L${fmt(tip.x - ax * ARROW - ay * wing)},${fmt(tip.y - ay * ARROW + ax * wing)}L${fmt(tip.x - ax * ARROW + ay * wing)},${fmt(tip.y - ay * ARROW - ax * wing)}Z`;
      const size = labels[i];
      let label: PlacedLabel | undefined;
      if (edge.label !== undefined && size !== undefined) {
        const mid = straight
          ? { x: (p0.x + p3.x) / 2, y: (p0.y + p3.y) / 2 }
          : { x: (p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8, y: (p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8 };
        const vertical = d0.x === 0 && d1.x === 0;
        const flat = d0.y === 0 && d1.y === 0;
        label =
          t !== undefined
            ? right
              ? { text: edge.label, x: (l0.x + l1.x) / 2, y: t.lane + 4 + size.h / 2, w: size.w, h: size.h }
              : { text: edge.label, x: t.lane + 8 + size.w / 2, y: (l0.y + l1.y) / 2, w: size.w, h: size.h }
            : vertical
              ? { text: edge.label, x: mid.x + 8 + size.w / 2, y: mid.y, w: size.w, h: size.h }
              : flat && straight
                ? { text: edge.label, x: mid.x, y: mid.y - 4 - size.h / 2, w: size.w, h: size.h }
                : { text: edge.label, x: mid.x, y: mid.y, w: size.w, h: size.h };
      }
      const head = [tip, { x: tip.x - ax * ARROW - ay * wing, y: tip.y - ay * ARROW + ax * wing }, { x: tip.x - ax * ARROW + ay * wing, y: tip.y - ay * ARROW - ax * wing }];
      const corners =
        label === undefined
          ? []
          : [
              { x: label.x - label.w / 2, y: label.y - label.h / 2 },
              { x: label.x + label.w / 2, y: label.y + label.h / 2 },
            ];
      const reach = [...(t !== undefined ? route : straight ? [p0, p3] : [p0, p1, p2, p3]), ...head, ...corners];
      return { placed: { edge, path, arrow, ...(label === undefined ? {} : { label }) }, reach };
    });

  // A detour's leg, a label beside a line or an arrowhead may poke past an edge of the boxes: past the top or left,
  // everything moves over to make room; past the bottom or right, the picture grows.
  let placed = place();
  const points = () => placed.flatMap((e) => e.reach);
  const dx = -Math.min(0, ...points().map((p) => p.x));
  const dy = -Math.min(0, ...points().map((p) => p.y));
  if (dx > 0 || dy > 0) {
    box.forEach((b) => {
      b.x += dx;
      b.y += dy;
    });
    detours.forEach((t) => (t.lane += right ? dy : dx));
    groups.forEach((g, j) => (groups[j] = { ...g, x: g.x + dx, y: g.y + dy, labelY: g.labelY + dy }));
    placed = place();
  }
  return {
    direction: o.direction,
    width: Math.max(width + dx, ...points().map((p) => p.x)),
    height: Math.max(height + dy, ...points().map((p) => p.y)),
    nodes: d.nodes.map((node, u) => {
      const b = box[u] ?? { x: 0, y: 0, w: 0, h: 0 };
      return { node, x: b.x, y: b.y, w: b.w, h: b.h };
    }),
    edges: placed.map((e) => e.placed),
    groups,
  };
}
