// The Agents list in compact mode (Settings › General): each agent a 5×5 mark (SwarmMark) in one dense field, its
// state the mark's shape and motion, with no words at rest. The marks flow as one swarm, edge to edge, in the list's
// order (an order's agents side by side) with no break between orders (swarmLayout.ts). A mark's hover, or its focus,
// says the agent's title and what it is doing; a click opens it as its row would, and its right-click menu is the
// row's. The field is one Tab stop: the arrow keys move through it as it lies on screen, Home and End to its ends.
import { memo, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent } from "react";
import type { AgentRow } from "../../../shared/contracts";
import { useData } from "../../src/data/react";
import type { LiveAgent } from "../../src/data/selectors";
import { ContextMenu, Tooltip, cx, useArrived } from "../../ui";
import { useSteadyLine } from "../live/parts";
import { describe, onOfflineMachine, type Line } from "../live/words";
import { panelRoute, toHash } from "../shell/routes";
import type { GroupLine } from "./model";
import { AgentMenu } from "./parts";
import { swarmPhase, type SwarmState } from "./swarmFrames";
import { SIDE, swarmLayout, UNIT } from "./swarmLayout";
import { SwarmMark } from "./SwarmMark";
import s from "./swarm.module.css";

/** The list's agents as one field, every order's in the list's order. None when there are no agents. */
export interface SwarmChunk {
  readonly swarm: string;
  readonly agents: readonly LiveAgent[];
}

/** The list's agents as one field (`key` names it in the list), its order lines left out. */
export const toSwarm = (items: readonly (GroupLine | LiveAgent)[], key: string): SwarmChunk[] => {
  const agents = items.filter((item): item is LiveAgent => !("group" in item));
  return agents.length === 0 ? [] : [{ swarm: `swarm:${key}`, agents }];
};

/** What a mark shows for an agent: its row's state, a working agent thinking or at a tool, an idle one on its own job. */
export const swarmStateOf = (row: Pick<AgentRow, "status" | "statusReason">, thinking: boolean): SwarmState => {
  switch (row.status) {
    case "waiting":
      return "waiting";
    case "failed":
      return "failed";
    case "done":
    case "cancelled":
      return "done";
    case "queued":
      return "queued";
    case "parked":
      return "paused";
    case "idle":
      // Idle on something of its own (its Monitor, its box): that runs; idle on nothing waits its turn.
      return row.statusReason?.trim() ? "job" : "queued";
    case "starting":
    case "working":
    case "stalled":
      return thinking ? "thinking" : "working";
  }
};

/**
 * One field of marks on the ground's lattice (swarmLayout.ts). `fill`: the ground reaches down through the list's
 * height left by its other rows (the list's own agents; another bot's don't). `stop`: the field's one Tab stop.
 */
export function SwarmField({ chunk, fill, stop, onStop }: { chunk: SwarmChunk; fill: boolean; stop: string | undefined; onStop: (id: string) => void }) {
  const { agents } = chunk;
  const ref = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ px: 0, width: 0, room: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    // In the list: the row it is in, the list's inner sizer (every row's height) and the scroller (its view).
    const item = el.closest<HTMLElement>("[data-index]");
    const inner = item?.parentElement?.parentElement ?? null;
    const scroller = inner?.parentElement ?? null;
    const measure = () => {
      const px = el.clientWidth;
      const width = Math.floor(px / UNIT);
      // The list's other rows as drawn (its sizer may still hold an estimate for this one).
      let others = 0;
      for (const row of inner?.querySelectorAll<HTMLElement>("[data-index]") ?? []) if (row !== item) others += row.offsetHeight;
      const room = fill && scroller !== null ? Math.floor((scroller.clientHeight - others) / UNIT) : 0;
      setSpace((was) => (was.px === px && was.room === room ? was : { px, width, room }));
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    if (scroller !== null) seen.observe(scroller);
    if (inner !== null) seen.observe(inner);
    return () => seen.disconnect();
  }, [fill]);
  const { at, height, used } = useMemo(() => swarmLayout(agents.length, space.width), [agents.length, space.width]);
  // The ground fills the list's height left by its other rows; the marks sit at its top, MARGIN cells in. Across, a
  // full line is centred to the px, and the ground's lattice shifted to match: the panel is seldom whole cells wide.
  const ground = Math.max(height + 2 * MARGIN, space.room);
  const margin = Math.max(0, Math.floor((space.px - (used * UNIT - 1)) / 2));
  const shift = margin % UNIT;
  const left = Math.floor(margin / UNIT);
  const style = useMemo(() => ({ height: ground * UNIT, "--shift": `${shift}px`, ...GROUND }) as CSSProperties, [ground, shift]);
  return (
    <div ref={ref} className={s.field} style={style} role="group" aria-label="Agents">
      {space.width > 0
        ? agents.map((a, i) => (
            <SwarmLink key={a.id} agent={a} x={shift + (left + (at[i]?.x ?? 0)) * UNIT} y={((at[i]?.y ?? 0) + MARGIN) * UNIT} stop={a.id === stop} onStop={onStop} />
          ))
        : null}
    </div>
  );
}

/** Cells above the field's first marks and below its last. */
const MARGIN = 1;

/** The ground's lattice: a cell of UNIT px less its 1 px gap, every UNIT px (swarm.module.css draws it). */
const GROUND = {
  "--unit": `${UNIT}px`,
  "--ground": `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${UNIT}' height='${UNIT}'%3E%3Crect width='${UNIT - 1}' height='${UNIT - 1}'/%3E%3C/svg%3E")`,
} as CSSProperties;

const SwarmLink = memo(function SwarmLink({ agent, x, y, stop, onStop }: { agent: LiveAgent; x: number; y: number; stop: boolean; onStop: (id: string) => void }) {
  const { row } = agent;
  const href = toHash(panelRoute(row.projectRef, { tab: "agents", agent: row.laneId }));
  const style = useMemo(() => ({ left: x, top: y, width: SIDE * UNIT - 1, height: SIDE * UNIT - 1 }), [x, y]);
  return (
    <ContextMenu menu={() => <AgentMenu row={row} href={href} />}>
      <SwarmTile agent={agent} href={href} style={style} tabIndex={stop ? 0 : -1} onFocus={() => onStop(agent.id)} onKeyDown={move} />
    </ContextMenu>
  );
});

/** The mark itself: a link under its hover, which takes the menu's props and ref as any element would. */
function SwarmTile({ agent, ...rest }: { agent: LiveAgent } & ComponentProps<"a">) {
  const { row } = agent;
  const offline = useData((d) => onOfflineMachine(row, (m) => d.machines[m]?.status));
  const line = useSteadyLine(describe(row, offline));
  const fresh = useArrived(`agents:${agent.project}`, agent.id);
  const doing = lineText(line);
  return (
    <Tooltip content={<SwarmTip title={row.title} doing={doing} tone={line.tone} />} side="top" delay={120}>
      <a {...rest} className={cx(s.tile, fresh && s.arrive)} data-swarm-mark="" data-state={row.status} aria-label={`${row.title}: ${doing}`}>
        <SwarmMark state={swarmStateOf(row, line.thinking)} side={SIDE} pitch={UNIT} phase={swarmPhase(agent.id)} still={offline} />
      </a>
    </Tooltip>
  );
}

const lineText = (line: Line): string => (line.machine === undefined ? line.words : `${line.words} ${line.machine}`);

/** The hover: the agent's title, and under it what it is doing now. */
function SwarmTip({ title, doing, tone }: { title: string; doing: string; tone: Line["tone"] }) {
  return (
    <span className={s.tip}>
      <span className={s.tipTitle}>{title}</span>
      <span className={cx(s.tipLine, tone === "warning" && s.tipWarning, tone === "danger" && s.tipDanger)}>{doing}</span>
    </span>
  );
}

/**
 * The arrow keys through the field as it lies on screen: ← and → along reading order, ↑ and ↓ to the mark nearest
 * above or below, Home and End to its ends. Across every field of the list, so ↓ goes on into the next field.
 */
function move(e: KeyboardEvent<HTMLAnchorElement>) {
  if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const from = e.currentTarget;
  const root = from.closest("[data-swarm-root]") ?? document;
  const all = [...root.querySelectorAll<HTMLElement>("[data-swarm-mark]")];
  const at = all.indexOf(from);
  let to: HTMLElement | undefined;
  if (e.key === "ArrowRight") to = all[at + 1];
  else if (e.key === "ArrowLeft") to = all[at - 1];
  else if (e.key === "Home") to = all[0];
  else if (e.key === "End") to = all.at(-1);
  else if (e.key === "ArrowUp" || e.key === "ArrowDown") to = nearest(from, all, e.key === "ArrowDown");
  else return;
  e.preventDefault();
  if (to === undefined) return;
  to.focus();
  to.scrollIntoView({ block: "nearest" });
}

/** The mark on the nearest line of marks below (or above) `from`, the one closest to it across. */
const nearest = (from: HTMLElement, all: readonly HTMLElement[], down: boolean): HTMLElement | undefined => {
  const a = from.getBoundingClientRect();
  const x = a.left + a.width / 2;
  let lineY: number | undefined;
  let best: { el: HTMLElement; dx: number } | undefined;
  for (const el of all) {
    const b = el.getBoundingClientRect();
    const beyond = down ? b.top >= a.bottom - 1 : b.bottom <= a.top + 1;
    if (!beyond) continue;
    if (lineY === undefined || (down ? b.top < lineY - 1 : b.top > lineY + 1)) {
      lineY = b.top;
      best = undefined;
    }
    if (Math.abs(b.top - lineY) > 1) continue;
    const dx = Math.abs(b.left + b.width / 2 - x);
    if (best === undefined || dx < best.dx) best = { el, dx };
  }
  return best?.el;
};
