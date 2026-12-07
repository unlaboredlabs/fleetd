// The Agents tab in compact mode (Settings › General): one dense field and nothing else. Each agent is a 5×5 mark
// (SwarmMark), its state the mark's shape and motion, with no words at rest; each live screen a square of the same
// cells showing its small picture. The marks flow as one swarm, edge to edge, in the list's order (an order's agents
// side by side, then the screens) with no break between orders (swarmLayout.ts). A mark's hover, or its focus, says
// what it is and what it is doing; a click opens it as its row would, and an agent's right-click menu is its row's.
// The field is one Tab stop: the arrow keys move through it as it lies on screen, Home and End to its ends.
import { memo, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent } from "react";
import type { AgentRow } from "../../../shared/contracts";
import { useData } from "../../src/data/react";
import type { LiveAgent } from "../../src/data/selectors";
import { ContextMenu, Tooltip, cx, useArrived } from "../../ui";
import { useSteadyLine } from "../live/parts";
import { describe, onOfflineMachine, type Line } from "../live/words";
import { panelRoute, toHash } from "../shell/routes";
import { useScreenFeed, useThumb } from "../sessions/feed";
import { siteOf, STATE_WORD, type BrowserSession } from "../sessions/model";
import { projectKey } from "../../src/data/store";
import { AgentMenu } from "./parts";
import { swarmPhase, type SwarmState } from "./swarmFrames";
import { SIDE, swarmLayout, UNIT } from "./swarmLayout";
import { SwarmMark } from "./SwarmMark";
import s from "./swarm.module.css";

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
 * The field: the project's agents, then its live screens, as one swarm of marks on the ground's lattice
 * (swarmLayout.ts), and nothing else. It scrolls on its own, and its ground reaches down to the bottom of the view.
 * `stop`: the field's one Tab stop, an agent's id or a screen's `screenKey`.
 */
export function SwarmField({ agents, screens, stop, onStop }: { agents: readonly LiveAgent[]; screens: readonly BrowserSession[]; stop: string | undefined; onStop: (id: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ px: 0, room: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    const scroller = el?.parentElement;
    if (el == null || scroller == null) return;
    const measure = () => {
      // Rounded down, so a part-px panel never gets a cell its last px can't hold.
      const px = Math.floor(el.getBoundingClientRect().width);
      const room = scroller.clientHeight;
      setSpace((was) => (was.px === px && was.room === room ? was : { px, room }));
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    seen.observe(scroller);
    return () => seen.disconnect();
  }, []);
  // The ground is whole cells both ways, never one cut at an edge: as many columns as the width holds, centred to
  // the px, and as many lines as the view holds (more when the marks need them, and then it scrolls).
  const cols = cellsIn(space.px);
  const count = agents.length + screens.length;
  const { at, height, used } = useMemo(() => swarmLayout(count, cols), [count, cols]);
  const rows = Math.max(height + 2 * MARGIN, cellsIn(space.room));
  const x0 = Math.max(0, Math.floor((space.px - (cols * UNIT - 1)) / 2));
  // The marks' full line centred on the ground, to the cell, so every lit cell falls on the ground's.
  const lead = Math.floor((cols - used) / 2);
  const style = useMemo(() => ({ height: Math.max(0, rows * UNIT - 1), "--x0": `${x0}px`, "--cols": cols, ...GROUND }) as CSSProperties, [rows, x0, cols]);
  const place = (i: number) => ({ x: x0 + (lead + (at[i]?.x ?? 0)) * UNIT, y: ((at[i]?.y ?? 0) + MARGIN) * UNIT });
  return (
    <div className={s.scroller}>
      <div ref={ref} className={s.field} style={style} role="group" aria-label="Agents and screens">
        {cols > 0 ? (
          <>
            {agents.map((a, i) => (
              <SwarmLink key={a.id} agent={a} {...place(i)} stop={a.id === stop} onStop={onStop} />
            ))}
            {screens.map((x, i) => (
              <ScreenLink key={x.id} screen={x} {...place(agents.length + i)} stop={screenKey(x) === stop} onStop={onStop} />
            ))}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** A screen's place among the field's Tab stops, apart from any agent's id. */
export const screenKey = (x: Pick<BrowserSession, "id">): string => `screen:${x.id}`;

/** How many whole cells `px` holds: n of them take n × UNIT less the last 1 px gap. */
const cellsIn = (px: number): number => Math.max(0, Math.floor((px + 1) / UNIT));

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

const ScreenLink = memo(function ScreenLink({ screen, x, y, stop, onStop }: { screen: BrowserSession; x: number; y: number; stop: boolean; onStop: (id: string) => void }) {
  const href = toHash(panelRoute(screen.projectRef, { tab: "sessions", session: screen.id }));
  const style = useMemo(() => ({ left: x, top: y, width: SIDE * UNIT - 1, height: SIDE * UNIT - 1 }), [x, y]);
  return <ScreenTile screen={screen} href={href} style={style} tabIndex={stop ? 0 : -1} onFocus={() => onStop(screenKey(screen))} onKeyDown={move} />;
});

/**
 * A live screen as a mark: its newest small picture (sessions/feed.ts) seen through the lattice, so it is cut into
 * the same big cells as the agents' marks and reads as a screen among them; its cells lit faintly until a picture
 * comes. Asking you to take over, it is edged in the warning's colour. Its hover says what it is for and its state.
 */
function ScreenTile({ screen: x, ...rest }: { screen: BrowserSession } & ComponentProps<"a">) {
  useScreenFeed(true);
  const thumb = useThumb(x.id);
  const fresh = useArrived(`sessions:${projectKey(x.projectRef)}`, x.id);
  const reason = x.state === "asking" ? x.handoff?.reason : undefined;
  const asking = reason !== undefined;
  const doing = reason ?? [STATE_WORD[x.state], siteOf(x)].filter((part) => part !== "").join(" · ");
  const phone = x.kind === "ios" || x.kind === "android";
  return (
    <Tooltip content={<SwarmTip title={x.purpose} doing={doing} tone={asking ? "warning" : "quiet"} />} side="top" delay={120}>
      <a {...rest} className={cx(s.tile, s.screen, phone && s.phone, fresh && s.arrive)} data-swarm-mark="" data-screen-mark="" data-state={x.state} aria-label={`Screen, ${x.purpose}: ${doing}`}>
        <span className={s.shot}>{thumb === undefined ? null : <img src={thumb} alt="" draggable={false} />}</span>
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
 * above or below, Home and End to its ends. Agents and screens alike.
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
