// The agents still in play, a row each (chat/Island.tsx opens them in its card): what wants attention first, then the
// agents at work, then those waiting (on their checks, their PR, a Monitor, their lead's answer, a free slot). A row is
// its live strip (PixelStrip: at work, its last seconds of work; waiting, how far what it waits on has got), its title,
// what it is doing or waits on in a few grey words, its model whole and how long, ticking; its tooltip says it all in
// full. Each row opens the agent in the panel's agents, where its live work and steer box are. Over the rows, the PRs
// they are on and a way to the panel's list.
import { Fragment, type ReactNode } from "react";
import { useDataIf } from "../../src/data/react";
import { StateGlyph, Text, Tooltip, cx, type GlyphState } from "../../ui";
import { changeLabel } from "../../../shared/gitHost";
import { phaseOf } from "../../../shared/glyph";
import { ranName, wholeId } from "../../../shared/modelLabel";
import { useHref } from "../shell/navigation";
import { panelRoute } from "../shell/routes";
import { useNow } from "./clock";
import { useSteadyLine } from "./parts";
import { AgentMark, PixelStrip } from "./PixelStrip";
import { SPARK_COLS, sparkAt, type AgentGroup, type ProjectRef, type Strip, type StripAgent, stripPrs } from "./strip";
import { waitedWords } from "./waits";
import s from "./live.module.css";

const GROUP_WORD: Readonly<Record<AgentGroup, string>> = { attention: "Needs attention", working: "Working", waiting: "Waiting" };

/** "now", "42s", "4m 12s", "41m", "1h 12m", "3d": how long, ticking by the second for its first ten minutes. */
export const tickFor = (ms: number): string => {
  const sec = Math.floor(Math.max(0, ms) / 1000);
  if (sec < 1) return "now";
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 10) return `${min}m ${String(sec % 60).padStart(2, "0")}s`;
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ${String(min % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d`;
};

/** The agent's glyph, where a strip says too little: waiting on you a block, stalled two bars, at work grain. */
export const glyphOf = (a: StripAgent, thinking: boolean): GlyphState =>
  a.state === "working" ? (thinking ? "thinking" : "working") : a.state === "needsYou" ? "waiting" : a.state === "onHold" ? "paused" : "queued";

/** The agents a row each, opened in the island's card: the PRs they are on, a way to the panel's list, and the rows. */
export function Lanes({ id, project, strip, onOpened }: { id: string; project: ProjectRef; strip: Strip; onOpened: () => void }) {
  const href = useHref();
  const agentHref = (laneId: string | null) => href(panelRoute(project, { tab: "agents", agent: laneId }));
  const prs = stripPrs(strip.prs);
  const groups = (["attention", "working", "waiting"] as const).map((g) => [g, strip.lanes.filter((a) => a.group === g)] as const).filter(([, l]) => l.length > 0);
  const skew = useDataIf((d) => d?.live.skewMs ?? 0);
  const now = useNow(true) + skew;
  return (
    <div id={id} className={s.lanes}>
      <div className={s.lanesHead}>
        <Text size="xs" tone="quiet">
          {prs.length === 0
            ? "Agents"
            : prs.map((part, i) => {
                if (typeof part === "string") return <Fragment key={i}>{part}</Fragment>;
                return (
                  <a key={i} className={s.pr} href={href(panelRoute(project, { tab: "prs", pr: { repo: null, number: part } }))} onClick={onOpened}>
                    {changeLabel(part)}
                  </a>
                );
              })}
        </Text>
        <Tooltip content="Open the agents list in the panel">
          <a className={s.all} href={agentHref(null)} onClick={onOpened}>
            All agents
          </a>
        </Tooltip>
      </div>
      <div className={s.sections}>
        {groups.map(([g, list]) => (
          <Group key={g} label={GROUP_WORD[g]} count={list.length}>
            {list.map((a) => (
              <LaneRow key={a.laneId} a={a} now={now} href={agentHref(a.laneId)} onOpened={onOpened} />
            ))}
          </Group>
        ))}
        {strip.more > 0 ? (
          <Tooltip content="The board lists only so many: the panel's agents list has them all">
            <a className={s.more} href={agentHref(null)} onClick={onOpened}>
              {strip.more} more {strip.more === 1 ? "agent" : "agents"}
            </a>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}

function Group({ label, count, children }: { label: string; count: number; children: ReactNode }) {
  return (
    <section className={s.group}>
      <h3 className={s.groupHead}>
        <span>{label}</span>
        <span className={s.groupCount}>{count}</span>
      </h3>
      <ul className={s.list} aria-label={label}>
        {children}
      </ul>
    </section>
  );
}

function Mark({ a, now, thinking }: { a: StripAgent; now: number; thinking: boolean }) {
  if (a.group === "attention") {
    return (
      <span className={cx(s.mark, s.markAttention)}>
        <StateGlyph state={glyphOf(a, thinking)} size="sm" />
      </span>
    );
  }
  if (a.group === "working" && a.spark !== undefined) {
    const samples = sparkAt(a.spark, now);
    if (samples.some((sample) => sample > 0)) return <PixelStrip className={s.mark} kind="work" samples={samples} cols={SPARK_COLS} />;
  }
  if (a.progress !== undefined) return <PixelStrip className={s.mark} kind="progress" done={a.progress.done} total={a.progress.total} cols={SPARK_COLS} />;
  return <AgentMark className={s.mark} state={a.group} phase={phaseOf(a.laneId)} />;
}

/** One agent's row: its mark, title, what it does or waits on, its model and how long; all of it in full on hover. */
function LaneRow({ a, now, href, onOpened }: { a: StripAgent; now: number; href: string; onOpened: () => void }) {
  const line = useSteadyLine(a.line);
  // The model's name whole in the row, its level only in the hint; never "·" between them.
  const model = ranName(a.modelName, a.model) || undefined;
  const whole = wholeId(a.model) ?? model;
  const full = line.machine === undefined ? line.words : `${line.words} ${line.machine}`;
  const took = a.since === undefined ? undefined : tickFor(now - a.since);
  const tip = (
    <span className={s.tip}>
      <span>{a.title}</span>
      <span className={s.tipQuiet}>
        {full}
        {a.progress === undefined ? "" : `, ${a.progress.done} of ${a.progress.total} done`}
        {a.since === undefined ? "" : a.group === "working" ? `, for ${waitedWords(now - a.since)}` : `, ${waitedWords(now - a.since)} so far`}
      </span>
      {model === undefined ? null : <span className={s.tipQuiet}>{a.effort === undefined || a.effort === "" ? whole : `${whole}, ${a.effort}`}</span>}
    </span>
  );
  return (
    <li>
      <Tooltip content={tip} side="right" align="start" gap={10} delay={350}>
        <a className={cx(s.lane, s[a.group])} href={href} onClick={onOpened}>
          <Mark a={a} now={now} thinking={line.thinking} />
          <span className={s.title}>{a.title}</span>
          <span className={s.doing}>{a.doing}</span>
          <span className={s.model}>{model ?? ""}</span>
          <span className={s.took}>{took ?? ""}</span>
        </a>
      </Tooltip>
    </li>
  );
}
