// A list you reorder by dragging a row, or with ⌥↑ / ⌥↓ on a focused one (ui/DESIGN.md). A press that moves a few
// pixels lifts the row (raised, a soft shadow, under the pointer); the rows it passes slide aside to open its gap; let
// go, the list takes the new order at once and the row glides from where it was let go into its slot (FLIP: in the
// frame the order changes, each row is put back where it was on screen and let glide to its new place, so no frame
// shows a row anywhere else). Any change of the order glides the same way: ⌥↑ / ⌥↓, or another desktop's move. Near the
// top or bottom of a list that scrolls, the list scrolls, faster the closer the pointer is to the edge, and the lifted
// row stays under the pointer; as on iOS and macOS, only once the pointer heads for that edge, or rests near it a
// moment, so a row picked up near an edge of a scrolled list doesn't set it moving. Esc puts it back. So does a list
// that changes under it (a move from another desktop, a row added or gone): rows go by key, never by an index from
// before. A click that didn't move is still a click. Only transform changes, on the rows' wrappers, so nothing lays out
// mid-drag; a glide in a column also moves the cuts that keep one row's words off another's (cuts). With reduced
// motion the rows still move with the pointer but nothing glides. Each move is announced
// (`status`, for a role="status" region). A grid (`grid`, the sidebar's pinned chats) works the same in two dimensions:
// the lifted cell rides the pointer both ways, drops on the cell nearest its centre, and the cells it passes slide one
// cell back along the reading order; ⌥← / ⌥→ move it one cell, ⌥↑ / ⌥↓ a row. A list may let a row out (`out`, the
// sidebar's pins and its other chats): dragged past the list's top or bottom it rides the pointer there, the others
// close up behind it, and let go there, it goes where `out` takes it (pinned, unpinned), or back if it stays. A
// list whose order isn't yours (`fixed`) lifts a row only to let it out, or to let it go on something inside the list
// (`onto`, the sidebar's sections). A row may lift with the rows under it as one block (`blocks`, a section's label and
// its chats): the block rides the pointer, the other blocks slide aside to open its gap, each as soon as the block's
// leading edge passes its middle, and let go, it takes that place, a fixed list's too.
//
// Pure helpers first, so the arithmetic is unit-tested; the hook is the pointer and keyboard glue.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

/** How far a press moves before it is a drag rather than a click. */
export const LIFT_PX = 4;
/** The glide into the new place: --dur-base. */
export const SETTLE_MS = 180;
/** How near the edge of a scrolling list the pointer starts it scrolling. */
export const EDGE_PX = 48;
/** The fastest it scrolls, at the edge or past it: px a frame. */
export const MAX_SCROLL_PX = 14;
/** How far the pointer heads for an edge, since the lift, before the list scrolls that way. */
export const ARM_PX = 6;
/** Or how long it rests near an edge. */
export const DWELL_MS = 500;

/**
 * Whether a pointer at `y`, in an edge's band (`speed` from edgeSpeed: negative near the top), has headed for that edge:
 * ARM_PX nearer it than the farthest from it the pointer has been since the lift (`low` to `high`).
 */
export const headedFor = (speed: number, y: number, low: number, high: number): boolean =>
  speed < 0 ? y <= high - ARM_PX : speed > 0 ? y >= low + ARM_PX : false;

/**
 * How far a list from `top` to `bottom` scrolls this frame with the pointer at `y`: none outside the edges' bands, then
 * easing in (squared) as the pointer nears an edge, up to MAX_SCROLL_PX at it and past it. Negative scrolls up.
 */
export const edgeSpeed = (y: number, top: number, bottom: number): number => {
  const band = Math.min(EDGE_PX, (bottom - top) / 3);
  if (band <= 0) return 0;
  const near = (inside: number) => MAX_SCROLL_PX * Math.min(1, Math.max(0, (band - inside) / band)) ** 2;
  if (y < top + band) return -near(y - top);
  if (y > bottom - band) return near(bottom - y);
  return 0;
};

/** The nearest ancestor of `el` that scrolls vertically: the list's own scroll, which a drag near its edges moves. */
const scrollerOf = (el: HTMLElement): HTMLElement | null => {
  for (let at = el.parentElement; at !== null; at = at.parentElement) {
    const y = window.getComputedStyle(at).overflowY;
    if (y === "auto" || y === "scroll") return at;
  }
  return null;
};

/** `items` with the one at `from` moved to `to`. */
export const moved = <T>(items: readonly T[], from: number, to: number): T[] => {
  const out = [...items];
  const [item] = out.splice(from, 1);
  if (item !== undefined) out.splice(to, 0, item);
  return out;
};

/**
 * Where a row lifted from `from` drops with its centre at `centre`: past every other row whose centre it reached. Held
 * at either end of the list, it reaches the end row's centre exactly, and takes that end.
 */
export const dropIndex = (centres: readonly number[], from: number, centre: number): number =>
  centres.reduce((n, c, i) => ((i < from && c < centre) || (i > from && c <= centre) ? n + 1 : n), 0);

/** How far row `i` slides aside while the row from `from` (`size` tall) is over `over`. */
export const shiftOf = (i: number, from: number, over: number, size: number): number => {
  if (from < over && i > from && i <= over) return -size;
  if (over < from && i >= over && i < from) return size;
  return 0;
};

/**
 * Where a block lifted from `from` and moved `travel` px drops, among blocks at `tops`, `heights` tall: past each one
 * whose middle its leading edge has passed (its bottom going down, its top going up), so a tall block needn't cover a
 * short one before it slides aside. The gaps between blocks are the nearer block's: nothing there drops nowhere.
 */
export const blockOver = (tops: readonly number[], heights: readonly number[], from: number, travel: number): number => {
  const top = (tops[from] ?? 0) + travel;
  const bottom = top + (heights[from] ?? 0);
  const middle = (i: number) => (tops[i] ?? 0) + (heights[i] ?? 0) / 2;
  let over = from;
  for (let i = from + 1; i < tops.length; i++) if (bottom > middle(i)) over = i;
  for (let i = from - 1; i >= 0; i--) if (top < middle(i)) over = i;
  return over;
};

/** A place on screen, from its list's top left. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** In a grid, the cell whose centre is nearest `at`. */
export const nearest = (centres: readonly Point[], at: Point): number =>
  centres.reduce((best, c, i) => {
    const b = centres[best] ?? c;
    return Math.hypot(c.x - at.x, c.y - at.y) < Math.hypot(b.x - at.x, b.y - at.y) ? i : best;
  }, 0);

/** In a grid, how far cell `i` slides while the cell from `from` is over `over`: into the place of the one before or after. */
export const gridShiftOf = (i: number, from: number, over: number, slots: readonly Point[]): Point => {
  const to = from < over && i > from && i <= over ? i - 1 : over < from && i >= over && i < from ? i + 1 : i;
  const a = slots[i];
  const b = slots[to];
  return a === undefined || b === undefined ? { x: 0, y: 0 } : { x: b.x - a.x, y: b.y - a.y };
};

/** A transform moving an element by `x`, `y`: a list's rows only ever move up and down, so theirs says just that. */
const translate = (x: number, y: number): string => (x === 0 ? `translateY(${String(y)}px)` : `translate(${String(x)}px, ${String(y)}px)`);

/** How far `el`'s transform moves it down. */
const offsetY = (el: HTMLElement): number => {
  const m = /translate(?:Y\((-?[\d.]+)px\)|\(-?[\d.]+px, (-?[\d.]+)px\))/u.exec(el.style.transform);
  return Number(m?.[1] ?? m?.[2] ?? 0);
};

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

const reduced = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A row's box on screen, from its list's top left. */
interface Box extends Point {
  readonly w: number;
  readonly h: number;
}

/** Each row's box on screen, from its list's: transforms and glides under way included. */
const onScreen = <K>(els: ReadonlyMap<K, HTMLElement>): ReadonlyMap<K, Box> =>
  new Map(
    [...els].map(([key, el]) => {
      const box = el.getBoundingClientRect();
      const list = el.parentElement?.getBoundingClientRect();
      return [key, { x: box.left - (list?.left ?? 0), y: box.top - (list?.top ?? 0), w: box.width, h: box.height }];
    }),
  );

/**
 * A row of a glide: its box at rest, how far off it the glide starts, whether the list has only now got it, and
 * whether it is the lifted one.
 */
interface Glider {
  readonly el: HTMLElement;
  readonly at: Box;
  readonly dx: number;
  readonly dy: number;
  readonly fresh: boolean;
  readonly lifted: boolean;
}

/** Far past any row's edge: a clip that reaches there cuts nothing off that side. */
const FAR = 10000;

/** What a glide shows of a row, as its style: clipped under a lower edge, and masked where other rows are. */
type Cut = Pick<CSSStyleDeclaration, "clipPath" | "mask">;

/**
 * A row `h` px tall shown down to `bottom` (px under its top) but for `holes` (boxes from its top left). The holes are
 * a mask, not the clip's own shape, so two that lie on each other still hide what is under both: one layer that is
 * all of the row, less a layer for each hole, each going its own way over a transition. The lower edge is the clip's:
 * a mask's layer big enough to reach past a row's edges is drawn soft.
 */
const cut = (h: number, bottom: number, holes: readonly Box[]): Cut => ({
  clipPath: `inset(${String(-FAR)}px ${String(-FAR)}px ${String(h - bottom)}px)`,
  mask: ["linear-gradient(#000, #000) no-clip subtract", ...holes.map((b) => `linear-gradient(#000, #000) ${String(b.x)}px ${String(b.y)}px / ${String(b.w)}px ${String(b.h)}px no-repeat no-clip add`)].join(", "),
});

/**
 * What a column's rows hide of one another while they glide, as each one's cut at the start and at the end, so no
 * frame draws two rows' words on each other, whatever is behind them (the sidebar on macOS is the window's own
 * material, which no fill of the page's can stand in for):
 * - of two rows that cross, the one drawn under is cut where the other is. The lifted row is over every other, a row
 *   going up over the rest, and of two alike the lower in the list, as the page draws them (base.css and the
 *   sidebar's z-index, then the order of the rows);
 * - a new row is uncovered by the rows going down to make room for it: cut under their upper edge, the space they
 *   keep above them included.
 * Every row moves on the one curve, so a cut that goes straight from its start to its end stays on the rows it is of.
 */
const cuts = (rows: readonly Glider[]): Map<HTMLElement, readonly [Cut, Cut]> => {
  const column = [...rows].sort((a, b) => a.at.y - b.at.y);
  const height = (r: Glider): number => (r.lifted ? 2 : r.dy > 0 ? 1 : 0);
  const out = new Map<HTMLElement, readonly [Cut, Cut]>();
  column.forEach((row, i) => {
    // A new row's cover: the first row under it going down, and where the row over that one ends, from this row's top.
    const first = row.fresh ? column.findIndex((r, j) => j > i && r.dy < 0) : -1;
    const [cover, above] = [column[first], column[first - 1]];
    const edge = above === undefined ? FAR : above.at.y + above.at.h - row.at.y;
    // Only a cover that starts over this row has anything of it to show.
    const [from, to] = cover !== undefined && edge + cover.dy < row.at.h ? [edge + cover.dy, edge] : [FAR, FAR];
    // Each row drawn over this one, from this row's top left, at the start and at the end: the ones that cross it on
    // the way. Two that go the same way by as much never do.
    const passing = column.flatMap((over, j) => {
      if (j === i || (over.dx === row.dx && over.dy === row.dy) || height(over) < height(row) || (height(over) === height(row) && j < i)) return [];
      const end = { x: over.at.x - row.at.x, y: over.at.y - row.at.y, w: over.at.w, h: over.at.h };
      const start = { ...end, x: end.x + over.dx - row.dx, y: end.y + over.dy - row.dy };
      return Math.min(start.y, end.y) < row.at.h && Math.max(start.y, end.y) + over.at.h > 0 ? [[start, end] as const] : [];
    });
    if (from === FAR && passing.length === 0) return;
    const [starts, ends] = [passing.map(([start]) => start), passing.map(([, end]) => end)];
    out.set(row.el, [cut(row.at.h, from, starts), cut(row.at.h, to, ends)]);
  });
  return out;
};

/**
 * The rows put back where they were on screen (`from`, as onScreen read them before the DOM changed) and let glide to
 * their places over `ms`, all in this frame: a row with nowhere to go, or new, just sits in its place. In a `column`
 * no two of them are drawn on each other on the way (cuts). Returns the rows it set going, cut ones too.
 */
const glide = <K>(els: ReadonlyMap<K, HTMLElement>, from: ReadonlyMap<K, Point>, ms: number, ease: string, column: boolean): HTMLElement[] => {
  // No row was on screen (the list's first rows, as the app opens): none has a place to glide from, and reading theirs
  // would lay out the whole window in the middle of its first paint.
  if (from.size === 0) return [];
  // Their places now, with nothing moving them: a glide under way, or a drag's offset, cleared first.
  for (const el of els.values()) {
    el.style.transition = "none";
    el.style.transform = "";
    el.style.clipPath = "";
    el.style.mask = "";
    delete el.dataset["gliding"];
  }
  const now = onScreen(els);
  const gliding: HTMLElement[] = [];
  const rows: Glider[] = [];
  for (const [key, el] of els) {
    const was = from.get(key);
    const at = now.get(key);
    const bx = was === undefined || at === undefined ? 0 : was.x - at.x;
    const by = was === undefined || at === undefined ? 0 : was.y - at.y;
    const goes = ms > 0 && (Math.abs(bx) >= 0.5 || Math.abs(by) >= 0.5);
    if (goes) {
      el.style.transform = translate(Math.abs(bx) >= 0.5 ? bx : 0, by);
      // Which way it goes, so a list can draw the rows going up over the ones they pass (data-gliding="up").
      el.dataset["gliding"] = by > 0 || (by === 0 && bx > 0) ? "up" : "down";
      gliding.push(el);
    } else el.style.transition = "";
    if (at !== undefined) rows.push({ el, at, dx: goes ? bx : 0, dy: goes ? by : 0, fresh: was === undefined, lifted: el.hasAttribute("data-lifted") || el.hasAttribute("data-carried") });
  }
  if (gliding.length === 0) return gliding;
  const cut = column ? cuts(rows) : new Map<HTMLElement, readonly [Cut, Cut]>();
  for (const [el, [start]] of cut) Object.assign(el.style, start);
  // Drawn where they were, then let go: the transition runs from there.
  void gliding[0]?.getBoundingClientRect();
  const over = `${String(ms)}ms ${ease}`;
  for (const el of gliding) {
    el.style.transition = `transform ${over}`;
    el.style.transform = "";
  }
  for (const [el, [, end]] of cut) {
    el.style.transition = `${el.style.transition === "" ? "" : `${el.style.transition}, `}clip-path ${over}, mask-position ${over}`;
    Object.assign(el.style, end);
  }
  return [...new Set([...gliding, ...cut.keys()])];
};

/** No rows: what a list carries while no block is lifted. */
const NO_KEYS: ReadonlySet<never> = new Set();

/** Which way a row leaves its list: past its top or its bottom. */
export type Way = "up" | "down";

export interface ReorderOptions<K extends string> {
  /** The rows, in the order they are on show. */
  readonly keys: readonly K[];
  /** A row went from `from` to `to`; `order` is the list after it. */
  readonly onMove: (order: K[], key: K, from: number, to: number) => void;
  /** The row's name, for the announcement. */
  readonly name: (key: K) => string;
  /** How the rows glide to new places: SETTLE_MS on --ease-out unless a list says (the sidebar's spring). */
  readonly settle?: { readonly ms: number; readonly ease: string } | undefined;
  /** The rows are cells of a grid this many columns wide, in reading order: they move both ways. */
  readonly grid?: { readonly columns: number } | undefined;
  /**
   * A row let go past the list's top or bottom (`way`), the pointer at `at` (on screen): one this leaves where it is
   * goes back.
   */
  readonly out?: ((key: K, way: Way, at: Point) => void) | undefined;
  /**
   * The list keeps its own order: a row lifts only to leave it (`out`), once the pointer has left the row (so a press
   * that wobbles is still a click), and inside the list it goes back to its place.
   */
  readonly fixed?: boolean | undefined;
  /**
   * How far out a row may go (top and bottom, on screen): past them it is away, and let go there it goes back. Undefined
   * for a row that may go anywhere.
   */
  readonly within?: ((key: K) => readonly [number, number] | undefined) | undefined;
  /**
   * A fixed list's lifted row may be let go on something inside the list (the sidebar's sections): `over` names what
   * the pointer at `at` (on screen) is on, null for nothing, and `drop` takes the row there.
   */
  readonly onto?: { readonly over: (key: K, at: Point) => string | null; readonly drop: (key: K, target: string) => void } | undefined;
  /**
   * A row that lifts with the rows under it as one block (the sidebar's section labels, each with its chats): the
   * blocks it moves among, in order, each its rows' keys from the top (its own headed by it); undefined for a row that
   * lifts alone. Let go, `onMove` gets the list's new order and the block's place before and after, among the blocks.
   */
  readonly blocks?: ((key: K) => readonly (readonly K[])[] | undefined) | undefined;
}

interface Press<K> {
  readonly key: K;
  /** Its index in the list at the lift (at the press until then). */
  from: number;
  /** The list's keys at the lift: a list changed since (a move from another desktop, a row added or gone) cancels it. */
  sig: string;
  /** Ends the press, dropping a lifted row (back, with `cancel`). */
  finish: (cancel: boolean) => void;
  /** Ends it at once: no drop, nothing called back (the list unmounting). */
  stop: () => void;
  /** Where the press was; moved with the list when something drawn with the lift moves it. */
  startY: number;
  readonly startX: number;
  readonly pointerId: number;
  lifted: boolean;
  centres: number[];
  tops: number[];
  heights: number[];
  /** A grid's cells at the lift: their top lefts, centres and sizes, on screen. */
  cells: { readonly at: Point; readonly centre: Point; readonly w: number; readonly h: number }[];
  bounds: readonly [number, number];
  over: number;
  /** The rows' top and bottom on screen at the lift, for a row that may leave them. */
  edges: readonly [number, number];
  /** Past one of them: let go now, it leaves the list that way. */
  out: Way | null;
  /** Past `within`: let go now, it goes back. */
  away: boolean;
  /** Over something of the list's that takes it (ReorderOptions.onto): let go now, it goes there. */
  onto: string | null;
  /** The row's top and bottom on screen at the press. */
  home: readonly [number, number];
  /** Puts the lifted row under the pointer. */
  place: () => void;
  /** The pointer's last place. */
  y: number;
  x: number;
  scroller: HTMLElement | null;
  /** The scroller's scrollTop at the lift: the rows' measures are from then. */
  scroll0: number;
  /** The autoscroll's next frame; 0 while it isn't scrolling. */
  frame: number;
  /** The pointer has headed for an edge, or rested near one: the list may scroll. */
  armed: boolean;
  /** The highest and lowest the pointer has been since the lift. */
  low: number;
  high: number;
  /** The rest near an edge being timed; 0 when none. */
  dwell: number;
  /** Lifted as a block: the blocks at the lift (its measures are theirs) and the rows that ride along under it. */
  block: { readonly units: readonly (readonly K[])[]; readonly carried: readonly K[] } | null;
}

interface Moving<K> {
  readonly key: K;
  readonly from: number;
  readonly over: number;
  readonly size: number;
  /** A grid's cells, from its top left: where each one sits, for the ones that slide aside. */
  readonly slots?: readonly Point[];
  /** It is past the list's top or bottom, on its way out (ReorderOptions.out). */
  readonly out?: Way | null;
  /** What it is over that takes it (ReorderOptions.onto). */
  readonly onto?: string | null;
  /** Lifted as a block: each row's block, by key; `from`, `over` and `size` are the blocks'. */
  readonly blocks?: ReadonlyMap<K, number>;
}

export interface Reorder<K extends string> {
  /** The rows in the order to draw them: the new order from the moment of the drop, before `keys` catches up. */
  readonly shown: readonly K[];
  /** Spread on each row's wrapper element. */
  readonly row: (key: K) => {
    ref: (el: HTMLElement | null) => void;
    onPointerDown: (e: PointerEvent) => void;
    onKeyDown: (e: KeyboardEvent) => void;
    onClickCapture: (e: MouseEvent) => void;
    onDragStart: (e: MouseEvent) => void;
    style: CSSProperties | undefined;
    "data-reorder-row": "";
    "data-lifted"?: "";
    /** It rides along under a lifted block's head (ReorderOptions.blocks). */
    "data-carried"?: "";
  };
  /** Spread on the list: `data-reorder` while a row is lifted, so the others glide aside. */
  readonly list: { "data-reorder"?: "" };
  /** The last move, in words: for a role="status" region. */
  readonly status: string;
  /** A lifted row is past the list's top or bottom, and would leave it that way if let go. */
  readonly leaving: Way | null;
  /** A row is lifted. */
  readonly lifted: boolean;
  /** What a lifted row is over, of the things that take it (ReorderOptions.onto); null over none. */
  readonly onto: string | null;
}

export function useReorder<K extends string>(options: ReorderOptions<K>): Reorder<K> {
  const { keys, name } = options;
  const els = useRef(new Map<K, HTMLElement>());
  const press = useRef<Press<K> | null>(null);
  const swallow = useRef(false);
  const refocus = useRef<K | null>(null);
  // The glides' ends and click guards on their way, and whether the list is still there for them.
  const timers = useRef(new Set<number>());
  const later = (f: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      f();
    }, ms);
    timers.current.add(id);
  };
  const [moving, setMoving] = useState<Moving<K> | null>(null);
  // The row just let go, raised until it has glided into its slot.
  const [landing, setLanding] = useState<K | null>(null);
  // The rows riding along under a lifted block's head, from its lift until it has landed.
  const [carrying, setCarrying] = useState<ReadonlySet<K>>(NO_KEYS as ReadonlySet<K>);
  // The order just made, shown until `keys` (the caller's) moves on: no frame of the old order after a drop.
  // Matched on the keys' text, not the array: a parent drawing the same rows again isn't the order catching up.
  const [pending, setPending] = useState<{ readonly for: string; readonly order: readonly K[] } | null>(null);
  const [status, setStatus] = useState("");
  const sig = keys.join("\n");
  const shown = pending !== null && pending.for === sig ? pending.order : keys;
  if (pending !== null && pending.for !== sig) setPending(null);
  // The rows on show, as text: what a lifted row's measures and index are of. Keys catching up to a move just made
  // leave it as it was.
  const showing = shown.join("\n");
  // What the window's listeners and the glide's timer read, as of the last render.
  const latest = useRef({ ...options, shown, sig, showing });
  useLayoutEffect(() => {
    latest.current = { ...options, shown, sig, showing };
  });

  // FLIP. When the rows' places are about to change (another order, or a lifted row let go), where each row is on
  // screen now, read before React touches the DOM; once it has, each row is put back there and glides to its new place,
  // in the same frame. A lifted row's list waits for the drop, keeping the places it had on screen before.
  // The read is in the render on purpose: it is the last moment the DOM still shows the old places (a class's
  // getSnapshotBeforeUpdate), and nothing drawn depends on it.
  const lifted = moving !== null;
  const placed = useRef({ showing, lifted });
  const first = useRef<ReadonlyMap<K, Point> | null>(null);
  /* eslint-disable react-hooks/refs */
  if (first.current === null && (showing !== placed.current.showing || (placed.current.lifted && !lifted))) first.current = onScreen(els.current);
  /* eslint-enable react-hooks/refs */
  const glides = useRef(0);
  useLayoutEffect(() => {
    placed.current = { showing, lifted };
    const from = first.current;
    if (lifted || from === null) return;
    first.current = null;
    const settle = latest.current.settle;
    const wait = reduced() ? 0 : (settle?.ms ?? SETTLE_MS);
    const gliding = glide(els.current, from, wait, settle?.ease ?? "var(--ease-out)", latest.current.grid === undefined);
    const n = ++glides.current;
    const landed = () => {
      if (glides.current !== n) return;
      for (const el of gliding) {
        el.style.transition = "";
        el.style.clipPath = "";
        el.style.mask = "";
        delete el.dataset["gliding"];
      }
      setLanding(null);
      setCarrying(NO_KEYS);
    };
    if (wait === 0) landed();
    else later(landed, wait);
  });

  // The list changed under a lifted row: it goes back, and nothing moves (its index would name another row now).
  useLayoutEffect(() => {
    const p = press.current;
    if (p?.lifted === true && p.sig !== showing) p.finish(true);
  }, [showing]);

  // Gone mid-press or mid-glide (a hub's group collapsed or removed): no listener, timer or call back outlives it.
  useEffect(
    () => () => {
      press.current?.stop();
      press.current = null;
      for (const id of timers.current) window.clearTimeout(id);
      timers.current.clear();
    },
    [],
  );

  // Something drawn with the lift (the sidebar's drop zone) moved the lifted row's list: its measures move with it, so
  // it stays under the pointer.
  useLayoutEffect(() => {
    const p = press.current;
    const el = p === null ? undefined : els.current.get(p.key);
    if (p === null || !p.lifted || el === undefined) return;
    const shift = el.getBoundingClientRect().top - offsetY(el) - (p.tops[p.from] ?? 0);
    if (Math.abs(shift) < 0.5) return;
    p.startY += shift;
    p.tops = p.tops.map((t) => t + shift);
    p.centres = p.centres.map((c) => c + shift);
    p.cells = p.cells.map((c) => ({ ...c, at: { x: c.at.x, y: c.at.y + shift }, centre: { x: c.centre.x, y: c.centre.y + shift } }));
    p.edges = [p.edges[0] + shift, p.edges[1] + shift];
    p.place();
  }, [moving?.key]);

  // A row moved by keyboard comes back focused: React may have taken its element out and put it back.
  useLayoutEffect(() => {
    const key = refocus.current;
    if (key === null) return;
    refocus.current = null;
    const el = els.current.get(key);
    const target = el?.querySelector<HTMLElement>("button, [tabindex]") ?? el;
    if (target !== undefined && !target.contains(document.activeElement)) target.focus();
  });

  /** `key` to `to`, from wherever it is in the list now: by key, never by an index from before. */
  const commit = (key: K, to: number) => {
    const now = latest.current;
    const from = now.shown.indexOf(key);
    if (from < 0 || from === to || to < 0 || to >= now.shown.length) return;
    const order = moved(now.shown, from, to);
    setPending({ for: now.sig, order });
    setStatus(`${now.name(key)} moved to ${String(to + 1)} of ${String(order.length)}`);
    now.onMove(order, key, from, to);
  };

  /** A block let go `over` another place among the blocks: its rows and the others' change places in the list. */
  const commitBlock = (key: K, units: readonly (readonly K[])[], from: number, over: number) => {
    const now = latest.current;
    if (from === over) return;
    const after = moved(units, from, over);
    const flat = after.flat();
    const theirs = new Set(flat);
    let next = 0;
    const order = now.shown.map((k) => (theirs.has(k) ? (flat[next++] ?? k) : k));
    setPending({ for: now.sig, order });
    setStatus(`${now.name(key)} moved to ${String(over + 1)} of ${String(after.length)}`);
    now.onMove(order, key, from, over);
  };

  /**
   * Let go (or Esc, `cancel`): the list takes the new order now, in one render with the lift's end, and the row glides
   * from where it was let go into its slot (or back), raised until it lands.
   */
  const drop = (p: Press<K>, cancel: boolean) => {
    // The click this release makes is the drop's, not the row's.
    swallow.current = true;
    later(() => (swallow.current = false), 0);
    setMoving(null);
    setLanding(p.key);
    // A list changed under it was put back (cancel): the lift's index would name another row now.
    if (cancel || latest.current.showing !== p.sig) return;
    // Let go outside, it goes where `out` takes it, or back; let go away, back.
    if (p.away) return;
    if (p.out !== null) latest.current.out?.(p.key, p.out, { x: p.x, y: p.y });
    else if (p.onto !== null) latest.current.onto?.drop(p.key, p.onto);
    else if (p.block !== null) commitBlock(p.key, p.block.units, p.from, p.over);
    else commit(p.key, p.over);
  };

  const begin = (e: PointerEvent, key: K, at: number) => {
    // `at` is where it was at the press: the lift finds it again by its key, in the list as it is then.
    const p: Press<K> = {
      key,
      from: at,
      sig: latest.current.showing,
      finish: () => undefined,
      stop: () => undefined,
      startY: e.clientY,
      startX: e.clientX,
      pointerId: e.pointerId,
      lifted: false,
      centres: [],
      tops: [],
      heights: [],
      cells: [],
      bounds: [at, at],
      over: at,
      edges: [0, 0],
      out: null,
      away: false,
      onto: null,
      home: [0, 0],
      place: () => undefined,
      y: e.clientY,
      x: e.clientX,
      scroller: null,
      scroll0: 0,
      frame: 0,
      armed: false,
      low: e.clientY,
      high: e.clientY,
      dwell: 0,
      block: null,
    };
    /** The lifted row under the pointer, the list scrolled or not, and the gap where it would drop. */
    const place = () => {
      const el = els.current.get(key);
      if (el === undefined || !p.lifted) return;
      // The measures are from the lift: a list scrolled since moved every row by as much, the lifted one with them.
      const scrolled = p.scroller === null ? 0 : p.scroller.scrollTop - p.scroll0;
      const [lo, hi] = p.bounds;
      const own = p.cells[p.from];
      // Past the list's top or bottom (as it is scrolled now), a row that may leave rides the pointer out, and the
      // others close up behind it.
      const within = latest.current.within?.(key);
      const away = within !== undefined && (p.y < within[0] || p.y > within[1]);
      // A block never leaves its list: it stays among the blocks, and takes a place there wherever it is let go.
      const free = latest.current.out !== undefined && p.block === null;
      const leaving: Way | null = !free || away ? null : p.y < p.edges[0] - scrolled ? "up" : p.y > p.edges[1] - scrolled ? "down" : null;
      const fixed = latest.current.fixed === true && p.block === null;
      const onto = !fixed || away || leaving !== null ? null : (latest.current.onto?.over(key, { x: p.x, y: p.y }) ?? null);
      const aim = (over: number) => {
        const to = away ? p.from : leaving !== null ? hi : fixed ? p.from : over;
        if (to === p.over && leaving === p.out && away === p.away && onto === p.onto) return;
        p.over = to;
        p.out = leaving;
        p.away = away;
        p.onto = onto;
        setMoving((m) => (m === null ? m : { ...m, over: to, out: leaving, onto }));
      };
      if (own !== undefined) {
        // A grid's cell: both ways, kept inside the grid, and over the cell its centre is nearest.
        const left = Math.min(...p.cells.map((c) => c.at.x));
        const top = Math.min(...p.cells.map((c) => c.at.y));
        const right = Math.max(...p.cells.map((c) => c.at.x + c.w));
        const bottom = Math.max(...p.cells.map((c) => c.at.y + c.h));
        const dx = clamp(p.x - p.startX, left - own.at.x, right - own.at.x - own.w);
        const dy = clamp(p.y - p.startY + scrolled, top - own.at.y, bottom - own.at.y - own.h);
        el.style.transform = translate(dx, latest.current.out === undefined ? dy : p.y - p.startY + scrolled);
        aim(
          nearest(
            p.cells.map((c) => c.centre),
            { x: own.centre.x + dx, y: own.centre.y + dy },
          ),
        );
        return;
      }
      const top = p.tops[p.from] ?? 0;
      const bottom = top + (p.heights[p.from] ?? 0);
      const travel = clamp(p.y - p.startY + scrolled, (p.tops[lo] ?? top) - top, (p.tops[hi] ?? 0) + (p.heights[hi] ?? 0) - bottom);
      const transform = `translateY(${String(free ? p.y - p.startY + scrolled : travel)}px)`;
      el.style.transform = transform;
      for (const k of p.block?.carried ?? []) {
        const row = els.current.get(k);
        if (row !== undefined) row.style.transform = transform;
      }
      aim(clamp(p.block === null ? dropIndex(p.centres, p.from, (p.centres[p.from] ?? 0) + travel) : blockOver(p.tops, p.heights, p.from, travel), lo, hi));
    };
    p.place = place;
    const box = els.current.get(key)?.getBoundingClientRect();
    p.home = [box?.top ?? e.clientY, box?.bottom ?? e.clientY];
    const restless = () => {
      if (p.dwell !== 0) window.clearTimeout(p.dwell);
      p.dwell = 0;
    };
    /**
     * A frame of the autoscroll: on while the pointer is near an edge and the list can still go that way, once armed.
     * Not yet armed, a pointer near an edge arms it by heading for it, or by resting there DWELL_MS.
     */
    const tick = () => {
      p.frame = 0;
      const scroller = p.scroller;
      if (!p.lifted || scroller === null) return;
      const box = scroller.getBoundingClientRect();
      const speed = edgeSpeed(p.y, box.top, box.bottom);
      if (speed === 0) return restless();
      if (!p.armed && headedFor(speed, p.y, p.low, p.high)) p.armed = true;
      if (!p.armed) {
        if (p.dwell === 0) {
          p.dwell = window.setTimeout(() => {
            p.dwell = 0;
            p.armed = true;
            if (p.frame === 0) tick();
          }, DWELL_MS);
        }
        return;
      }
      restless();
      const before = scroller.scrollTop;
      scroller.scrollTop = before + speed;
      if (scroller.scrollTop === before) return;
      place();
      p.frame = window.requestAnimationFrame(tick);
    };
    const onMove = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== p.pointerId) return;
      const el = els.current.get(key);
      if (el === undefined) return;
      p.y = ev.clientY;
      p.x = ev.clientX;
      if (!p.lifted) {
        if (Math.hypot(p.x - p.startX, p.y - p.startY) < LIFT_PX) return;
        const units = latest.current.blocks?.(key);
        // A wobble that stays on the row is still a click in a fixed list; a block lifts as a row of any list does.
        if (latest.current.fixed === true && units === undefined && p.y >= p.home[0] && p.y <= p.home[1]) return;
        const { shown: order, showing: now } = latest.current;
        const from = order.indexOf(key);
        if (from < 0) return p.stop();
        p.from = from;
        p.over = from;
        p.sig = now;
        const rects = order.map((k) => els.current.get(k)?.getBoundingClientRect());
        p.tops = rects.map((r) => r?.top ?? 0);
        p.heights = rects.map((r) => r?.height ?? 0);
        p.centres = rects.map((r) => (r === undefined ? 0 : r.top + r.height / 2));
        if (latest.current.grid !== undefined) {
          p.cells = rects.map((r) => ({
            at: { x: r?.left ?? 0, y: r?.top ?? 0 },
            centre: { x: (r?.left ?? 0) + (r?.width ?? 0) / 2, y: (r?.top ?? 0) + (r?.height ?? 0) / 2 },
            w: r?.width ?? 0,
            h: r?.height ?? 0,
          }));
        }
        p.bounds = [0, order.length - 1];
        // A block's measures are the blocks': each from its first row's top to its last row's bottom.
        const unit = units?.findIndex((u) => u[0] === key) ?? -1;
        if (units !== undefined) {
          const of = (k: K | undefined) => (k === undefined ? undefined : rects[order.indexOf(k)]);
          const spans = units.map((u) => [of(u[0]), of(u[u.length - 1])] as const);
          if (unit < 0 || spans.some(([a, b]) => a === undefined || b === undefined)) return p.stop();
          p.tops = spans.map(([a]) => a?.top ?? 0);
          p.heights = spans.map(([a, b]) => (b?.bottom ?? 0) - (a?.top ?? 0));
          p.centres = p.tops.map((t, i) => t + (p.heights[i] ?? 0) / 2);
          p.from = unit;
          p.over = unit;
          p.bounds = [0, units.length - 1];
          p.block = { units, carried: units[unit]?.slice(1) ?? [] };
        }
        p.edges = [Math.min(...p.tops), Math.max(...p.tops.map((t, i) => t + (p.heights[i] ?? 0)))];
        p.scroller = scrollerOf(el);
        p.scroll0 = p.scroller?.scrollTop ?? 0;
        p.scroller?.addEventListener("scroll", place);
        p.low = p.y;
        p.high = p.y;
        p.lifted = true;
        try {
          el.setPointerCapture(p.pointerId);
        } catch {
          // A pointer already gone: the window's listeners still see it.
        }
        if (p.block !== null && units !== undefined) {
          // The others slide by the block and the space after it (before it, for the last), into where it was.
          const [top, height] = [p.tops[unit] ?? 0, p.heights[unit] ?? 0];
          const after = p.tops[unit + 1];
          const before = unit > 0 ? (p.tops[unit - 1] ?? 0) + (p.heights[unit - 1] ?? 0) : top;
          const size = after !== undefined ? after - top : height + top - before;
          setCarrying(new Set(p.block.carried));
          setMoving({ key, from: unit, over: unit, size, blocks: new Map(units.flatMap((u, i) => u.map((k) => [k, i] as const))) });
        } else setMoving({ key, from, over: from, size: p.heights[from] ?? 0, ...(p.cells.length === 0 ? {} : { slots: p.cells.map((c) => c.at) }) });
      }
      p.low = Math.min(p.low, p.y);
      p.high = Math.max(p.high, p.y);
      place();
      if (p.frame === 0) tick();
    };
    p.stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onEsc, true);
      p.scroller?.removeEventListener("scroll", place);
      if (p.frame !== 0) window.cancelAnimationFrame(p.frame);
      p.frame = 0;
      restless();
      if (press.current === p) press.current = null;
    };
    p.finish = (cancel) => {
      p.stop();
      if (p.lifted) drop(p, cancel);
    };
    const onUp = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === p.pointerId) p.finish(false);
    };
    const onCancel = () => p.finish(true);
    const onEsc = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== "Escape" || !p.lifted) return;
      ev.preventDefault();
      ev.stopPropagation();
      p.finish(true);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onEsc, true);
    press.current = p;
  };

  const row = (key: K): ReturnType<Reorder<K>["row"]> => {
    const at = shown.indexOf(key);
    const raised = moving?.key === key || landing === key;
    const carried = carrying.has(key);
    const block = moving?.blocks?.get(key);
    const shift: Point =
      moving === null || raised || carried
        ? { x: 0, y: 0 }
        : moving.blocks !== undefined
          ? { x: 0, y: block === undefined ? 0 : shiftOf(block, moving.from, moving.over, moving.size) }
          : moving.slots === undefined
          ? { x: 0, y: shiftOf(at, moving.from, moving.over, moving.size) }
          : gridShiftOf(at, moving.from, moving.over, moving.slots);
    return {
      ref: (el) => {
        if (el === null) els.current.delete(key);
        else els.current.set(key, el);
      },
      onPointerDown: (e) => {
        // A finger that moves scrolls the list.
        if (e.pointerType === "touch") return;
        // The main button, unmodified (⌃-click is the context menu on a Mac); one at a time; never while one lands.
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || press.current !== null || moving !== null || landing !== null || (shown.length < 2 && options.out === undefined)) return;
        begin(e, key, at);
      },
      onKeyDown: (e) => {
        // A list's rows move a place with ⌥↑ / ⌥↓; a grid's cells a cell with ⌥← / ⌥→ and a row with ⌥↑ / ⌥↓.
        const columns = options.grid?.columns;
        const step = { ArrowUp: -(columns ?? 1), ArrowDown: columns ?? 1, ...(columns === undefined ? {} : { ArrowLeft: -1, ArrowRight: 1 }) }[e.key];
        if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || step === undefined || moving !== null || options.fixed === true) return;
        e.preventDefault();
        const up = step < 0;
        const to = clamp(at + step, 0, shown.length - 1);
        if (to === at) {
          setStatus(`${name(key)} is already ${up ? "first" : "last"}`);
          return;
        }
        refocus.current = key;
        commit(key, to);
      },
      onClickCapture: (e) => {
        if (!swallow.current) return;
        swallow.current = false;
        e.preventDefault();
        e.stopPropagation();
      },
      // An avatar's image would start the browser's own drag.
      onDragStart: (e) => e.preventDefault(),
      style: shift.x === 0 && shift.y === 0 ? undefined : { transform: translate(shift.x, shift.y) },
      "data-reorder-row": "",
      ...(raised ? { "data-lifted": "" as const } : {}),
      ...(carried ? { "data-carried": "" as const } : {}),
    };
  };

  return { shown, row, list: moving === null ? {} : { "data-reorder": "" }, status, leaving: moving?.out ?? null, lifted: moving !== null, onto: moving?.onto ?? null };
}
