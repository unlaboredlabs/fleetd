// The breakdown: agent time by what was happening, under its headings, with what is inside each part; the critical path
// the same way on an order, the slowest and repeated commands, the CI checks and the time spent waiting on you. With
// compare on, each part shows the period before beside this one. Every part opens the spans behind it.
import { Fragment, type ReactNode } from "react";
import { byHeading, partKinds, partLabel, partNote, partTotals, type HeadingTotal, type PartTotal, type TimePart } from "../../../shared/timeParts";
import { profileWord, Text, Truncate, cx, humanizeKey } from "../../ui";
import { fmtTokens } from "../live/format";
import type { Linked } from "./data";
import { kindWord, agentName, delta, fmtBytes, fmtDur, gapText, pct, rangeText, type Missing, type Names } from "./format";
import { partStyle } from "./look";
import type { TimeBreakdownOutput } from "./types";
import s from "./Time.module.css";

export interface BreakdownProps {
  readonly data: TimeBreakdownOutput;
  readonly order: boolean;
  readonly missing: Missing | undefined;
  /** Span ids per part on the critical path. */
  readonly pathIds: ReadonlyMap<TimePart, readonly number[]>;
  readonly onLinked: (linked: Linked) => void;
  /** Who ran a repeated command: the agent by what it worked on. */
  readonly names: Names;
  /** True while the previous filter's figures stay visible during an unseen filter change. */
  readonly dimmed?: boolean | undefined;
  /** True when Compare is on and main totals are shown while the comparison period is still loading. */
  readonly comparePending?: boolean | undefined;
}

/** Who ran it, by what it worked on; undefined when this app hasn't seen that agent (another piece of work). */
const agentOf = (names: Names, threadId: string): string | undefined => {
  if (names.leads.has(threadId)) return "lead";
  const lane = names.threads.get(threadId);
  return lane === undefined ? undefined : agentName(lane);
};

/** "Bash 49m (67) · git 2m (5)": the biggest kinds in a part; first token carries its ≈. A lone kind says nothing new. */
export const kindsText = (p: PartTotal, seen: Parameters<typeof partNote>[1]): string => {
  const kinds = p.kinds.filter((k) => k.ms > 0).sort((a, b) => b.ms - a.ms);
  const calls = p.part === "commands" || p.part === "files";
  const inside =
    kinds.length < 2 && !calls
      ? []
      : kinds.slice(0, 4).map((k) => `${kindWord(k.kind)} ${k.kind === "model.first_token" ? "≈ " : ""}${fmtDur(k.ms)}${calls ? ` (${k.n})` : ""}`);
  return [partNote(p.part, seen), ...inside].filter((x) => x !== undefined).join(" · ");
};

const partLink = (part: TimePart): Linked => ({ title: partLabel(part), kinds: partKinds(part) });

export function Swatch({ part }: { part: TimePart }) {
  return <span className={cx(s.swatch)} style={partStyle(part)} aria-hidden />;
}

function Section({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return (
    <section className={cx(s.section)}>
      <div className={cx(s.sectionHead)}>
        <Text as="h3" strong>
          {title}
        </Text>
        <Text size="xs" tone="quiet">
          {detail}
        </Text>
      </div>
      {children}
    </section>
  );
}

/** A table row that opens the spans behind it. Cells wrap or truncate; the row grows to its tallest cell. */
function RowButton({ onClick, label, children, className }: { onClick: () => void; label: string; children: ReactNode; className?: string | undefined }) {
  return (
    <button type="button" className={cx(s.tableRow, className)} onClick={onClick} aria-label={label}>
      {children}
    </button>
  );
}

const Num = ({ children, tone }: { children: string; tone?: "quiet" | "danger" | "default" }) => (
  <Text size="sm" mono tabular tone={tone ?? "default"} className={cx(s.num)}>
    {children}
  </Text>
);

/** Parts under their headings, longest first; bars share one scale and the longest part's name is in bold, so it stands out. */
function PartRows({ headings, whole, was, comparePending, label, onPart }: {
  headings: readonly HeadingTotal[];
  whole: number;
  /** The period before, by part; absent when nothing is compared. */
  was?: ReadonlyMap<TimePart, number> | undefined;
  /** Reserves the before/change columns with `–` while the comparison call is still in flight. */
  comparePending?: boolean | undefined;
  label: (p: PartTotal) => string;
  onPart: (p: PartTotal) => void;
}) {
  const max = Math.max(1, ...headings.map((h) => h.parts[0]?.ms ?? 0));
  const seen = headings.flatMap((h) => h.parts.map((p) => ({ part: p.part, ms: p.ms + (was?.get(p.part) ?? 0) })));
  const showCompare = was !== undefined || comparePending === true;
  const change = (before: number, ms: number) => (
    <>
      <Num tone="quiet">{fmtDur(before)}</Num>
      <Num tone="quiet">{delta(before, ms)}</Num>
    </>
  );
  const pendingCells = (
    <>
      <Num tone="quiet">–</Num>
      <Num tone="quiet">–</Num>
    </>
  );
  return headings.map((h) => (
    <Fragment key={h.heading}>
      <div className={cx(s.tableHead, s.partHead)} role="row">
        <Text size="sm" tone="quiet">
          {h.heading}
        </Text>
        <Num tone="quiet">{fmtDur(h.ms)}</Num>
        <Num tone="quiet">{pct(h.ms, whole)}</Num>
        {showCompare ? (
          <>
            <span />
            <span />
            {was !== undefined ? change(h.parts.reduce((n, p) => n + (was.get(p.part) ?? 0), 0), h.ms) : pendingCells}
          </>
        ) : null}
      </div>
      {h.parts.map((p) => (
        <RowButton key={p.part} onClick={() => onPart(p)} label={label(p)}>
          <span className={cx(s.catCell)}>
            <Swatch part={p.part} />
            <Truncate expand="none" strong={p.ms === max}>
              {partLabel(p.part)}
            </Truncate>
          </span>
          <Num>{fmtDur(p.ms)}</Num>
          <Num tone="quiet">{pct(p.ms, whole)}</Num>
          <span className={cx(s.meter)} aria-hidden>
            <span style={{ ...partStyle(p.part), width: p.ms === 0 ? 0 : `${Math.max(2, (p.ms / max) * 100)}%` }} />
          </span>
          <Truncate expand="none" size="xs" tone="quiet" lines={2}>
            {kindsText(p, seen)}
          </Truncate>
          {showCompare ? (was !== undefined ? change(was.get(p.part) ?? 0, p.ms) : pendingCells) : null}
        </RowButton>
      ))}
    </Fragment>
  ));
}

export function Breakdown({ data: b, order, missing, pathIds, onLinked, names, dimmed, comparePending }: BreakdownProps) {
  const agent = b.agentMs;
  if (agent === 0) {
    return (
      <div className={cx(s.scroll, dimmed === true && s.dimmed)} data-screen="time.breakdown.empty" data-dimmed={dimmed === true ? "true" : undefined}>
        <Summary b={b} order={order} />
        <div className={cx(s.empty)}>
          <Text strong>No agent time in this period</Text>
          <Text tone="quiet">Nothing ran here in the range picked. Try a longer range or another bot.</Text>
        </div>
      </div>
    );
  }
  const prev = b.compare;
  const showCompare = prev !== undefined || comparePending === true;
  const was = new Map(partTotals(prev?.byCategory ?? []).map((p) => [p.part, p.ms]));
  const now = partTotals(b.byCategory);
  // A part that took time before and none now still shows its change.
  const gone = [...was].filter(([part, ms]) => ms > 0 && !now.some((p) => p.part === part)).map(([part]) => ({ part, ms: 0, kinds: [] }));
  const headings = byHeading([...now, ...gone].filter((p) => p.ms > 0 || (was.get(p.part) ?? 0) > 0));
  const path = order ? b.criticalPath : undefined;
  const pathTotal = path === undefined ? 0 : path.endMs - path.startMs;
  const idleMs = path?.totals.find((c) => c.cat === "idle")?.ms ?? 0;
  return (
    <div className={cx(s.scroll, dimmed === true && s.dimmed)} data-screen="time.breakdown" data-dimmed={dimmed === true ? "true" : undefined}>
      <Summary b={b} order={order} />
      <div className={cx(s.table, showCompare ? s.catsCompare : s.cats)} role="table" aria-label="Agent time by part">
        <div className={cx(s.tableHead)} role="row">
          <Text size="xs" tone="quiet">
            Agent time
          </Text>
          <span />
          <span />
          <span />
          <Text size="xs" tone="quiet">
            inside
          </Text>
          {showCompare ? (
            <>
              <Text size="xs" tone="quiet" className={cx(s.num)}>
                before
              </Text>
              <Text size="xs" tone="quiet" className={cx(s.num)}>
                change
              </Text>
            </>
          ) : null}
        </div>
        <PartRows
          headings={headings}
          whole={agent}
          was={prev === undefined ? undefined : was}
          comparePending={comparePending}
          label={(p) => `${partLabel(p.part)}: ${fmtDur(p.ms)}, ${pct(p.ms, agent)} of agent time. Show these spans.`}
          onPart={(p) => onLinked(partLink(p.part))}
        />
      </div>
      {prev !== undefined ? (
        <Text as="p" size="xs" tone="quiet" className={cx(s.after)}>
          Before: {rangeText(Date.parse(prev.since), Date.parse(prev.until))} · agent time {fmtDur(prev.agentMs)} → {fmtDur(agent)} ({delta(prev.agentMs, agent)})
        </Text>
      ) : comparePending === true ? (
        <Text as="p" size="xs" tone="quiet" className={cx(s.after)}>
          Comparing with the period before…
        </Text>
      ) : null}

      {b.byProfile !== undefined && b.byProfile.length > 0 ? <ByProfile b={b} /> : null}

      {path !== undefined ? (
        <Section
          title="Critical path"
          detail={`${fmtDur(pathTotal)} end to end; ${fmtDur(path.offPathMs)} of agent time ran off it${path.nothingRunningMs > 0 ? `; ${fmtDur(path.nothingRunningMs)} with nothing running (missing data)` : ""}`}
        >
          <div className={cx(s.table, s.cats)} role="table" aria-label="Critical path by part">
            <PartRows
              headings={byHeading(partTotals(path.totals).filter((p) => p.ms > 0))}
              whole={pathTotal}
              label={(p) => `${partLabel(p.part)} on the critical path: ${fmtDur(p.ms)}. Light these spans.`}
              onPart={(p) => onLinked({ ...partLink(p.part), title: `${partLabel(p.part)} on the critical path${path.segmentsTruncated ? ", the part drawn" : ""}`, spanIds: pathIds.get(p.part) ?? [] })}
            />
            {idleMs > 0 ? (
              <div className={cx(s.tableHead, s.partHead)} role="row">
                <Text size="sm">Nothing running</Text>
                <Num>{fmtDur(idleMs)}</Num>
                <Num tone="quiet">{pct(idleMs, pathTotal)}</Num>
              </div>
            ) : null}
          </div>
        </Section>
      ) : null}

      {b.topCommands.length > 0 ? (
        <Section title="Slowest commands" detail="per call: each call's own time, so calls that ran together can overlap">
          <div className={cx(s.table, s.cmdTable)} role="table" aria-label="Slowest commands">
            <div className={cx(s.tableHead)} role="row">
              {["Command", "runs", "total", "median", "longest", "failed"].map((h, i) => (
                <Text key={h} size="xs" tone="quiet" className={cx(i > 0 && s.num)}>
                  {h}
                </Text>
              ))}
            </div>
            {b.topCommands.map((c) => (
              <RowButton
                key={c.label}
                onClick={() => onLinked({ title: c.label, rule: "slow_commands", label: c.label })}
                label={`${c.label}: ${c.n} runs, ${fmtDur(c.totalMs)}. Show these spans.`}
              >
                <Truncate expand="none" mono size="sm">
                  {c.label}
                </Truncate>
                <Num>{String(c.n)}</Num>
                <Num>{fmtDur(c.totalMs)}</Num>
                <Num>{fmtDur(c.p50Ms)}</Num>
                <Num>{fmtDur(c.maxMs)}</Num>
                <Num tone={c.failed > 0 ? "danger" : "quiet"}>{String(c.failed)}</Num>
              </RowButton>
            ))}
          </div>
        </Section>
      ) : null}

      {b.repeated.length > 0 ? (
        <Repeated b={b} names={names} onLinked={onLinked} />
      ) : null}

      {b.ciChecks.length > 0 ? (
        <Section title="Longest CI checks" detail={`The CI's own start and end for each run, ±1 s; "on path" is what a check added past the second-slowest`}>
          <div className={cx(s.table, s.cmdTable)} role="table" aria-label="CI checks">
            <div className={cx(s.tableHead)} role="row">
              {["Check", "runs", "total", "median", "longest", "on path"].map((h, i) => (
                <Text key={h} size="xs" tone="quiet" className={cx(i > 0 && s.num)}>
                  {h}
                </Text>
              ))}
            </div>
            {b.ciChecks.map((c) => (
              <RowButton
                key={c.name}
                onClick={() => onLinked({ title: `CI check ${c.name}`, kinds: ["ci.check"], check: c.name })}
                label={`CI check ${c.name}: ${c.n} runs, ${fmtDur(c.totalMs)}. Show these spans.`}
              >
                <Truncate expand="none" mono size="sm">
                  {c.name}
                </Truncate>
                <Num>{String(c.n)}</Num>
                <Num>{fmtDur(c.totalMs)}</Num>
                <Num>{fmtDur(c.p50Ms)}</Num>
                <Num>{fmtDur(c.maxMs)}</Num>
                <Num tone={c.criticalExcessMs > 0 ? "default" : "quiet"}>{c.criticalExcessMs > 0 ? `+${fmtDur(c.criticalExcessMs)}` : "–"}</Num>
              </RowButton>
            ))}
          </div>
        </Section>
      ) : null}

      {b.humanWait.n > 0 ? (
        <Section title="Waiting on you" detail="blocking asks and approvals, from publish to your answer">
          <RowButton
            className={cx(s.humanRow)}
            onClick={() => onLinked(partLink("you"))}
            label="Show the waits on you"
          >
            <Swatch part="you" />
            <Text>
              {fmtDur(b.humanWait.totalMs)} over {b.humanWait.n} wait{b.humanWait.n === 1 ? "" : "s"}
              {b.humanWait.longest !== undefined ? (
                <>
                  ; longest {b.humanWait.longest.label !== undefined ? `${humanizeKey(b.humanWait.longest.label)}, ` : ""}
                  {fmtDur(b.humanWait.longest.ms)}
                </>
              ) : null}
            </Text>
          </RowButton>
        </Section>
      ) : null}

      <Notes b={b} missing={missing} />
    </div>
  );
}

/** Commands run again with nothing edited between; the agent column only when this app knows one of their agents. */
/** Agent time and usage on each task profile: what medium saved shows beside what ran high. */
function ByProfile({ b }: { b: TimeBreakdownOutput }) {
  const rows = b.byProfile ?? [];
  const total = rows.reduce((n, r) => n + r.agentMs, 0);
  return (
    <Section title="By task profile" detail="Agent time and output tokens on each; the lead and every review run high">
      <div className={cx(s.table, s.profileTable)} role="table" aria-label="Agent time by task profile">
        <div className={cx(s.tableHead)} role="row">
          {["Profile", "agent time", "share", "model time", "output tokens"].map((h, i) => (
            <Text key={h} size="xs" tone="quiet" className={cx(i > 0 && s.num)}>
              {h}
            </Text>
          ))}
        </div>
        {rows.map((r) => (
          <div key={r.profile} className={cx(s.tableHead, s.profileRow)} role="row">
            <Text size="sm">{profileWord(r.profile)}</Text>
            <Num>{fmtDur(r.agentMs)}</Num>
            <Num tone="quiet">{pct(r.agentMs, total)}</Num>
            <Num>{fmtDur(r.modelMs)}</Num>
            <Num>{fmtTokens(r.outputTokens)}</Num>
          </div>
        ))}
      </div>
    </Section>
  );
}

function Repeated({ b, names, onLinked }: { b: TimeBreakdownOutput; names: Names; onLinked: BreakdownProps["onLinked"] }) {
  const byAgent = b.repeated.some((r) => agentOf(names, r.threadId) !== undefined);
  return (
    <Section title="Repeated commands" detail="the same command in one session with nothing edited between runs">
      <div className={cx(s.table, byAgent ? s.repTable : s.repTableNoAgent)} role="table" aria-label="Repeated commands">
        <div className={cx(s.tableHead)} role="row">
          {["Ran again with no edit between", ...(byAgent ? ["agent"] : []), "runs", "total"].map((h, i) => (
            <Text key={h} size="xs" tone="quiet" className={cx(i > 0 && s.num)}>
              {h}
            </Text>
          ))}
        </div>
        {b.repeated.map((r, i) => (
          <RowButton
            key={`${r.label}-${i}`}
            onClick={() => onLinked({ title: `${r.label} repeated with no edit`, rule: "repeat_no_change", label: r.label })}
            label={`${r.label}: ${r.n} runs in a row. Show these spans.`}
          >
            <Truncate expand="none" mono size="sm">
              {r.label}
            </Truncate>
            {byAgent ? (
              <Truncate expand="none" size="xs" tone="quiet" className={cx(s.num)}>
                {agentOf(names, r.threadId) ?? "–"}
              </Truncate>
            ) : null}
            <Num>{`${r.n}×`}</Num>
            <Num>{fmtDur(r.totalMs)}</Num>
          </RowButton>
        ))}
      </div>
    </Section>
  );
}

function Summary({ b, order }: { b: TimeBreakdownOutput; order: boolean }) {
  const n = b.coverage.gaps.length;
  return (
    <div className={cx(s.summary)}>
      <div className={cx(s.summaryLine)}>
        <Text tabular>
          {order ? "wall" : "wall of all work"} {fmtDur(b.wallMs)} · agent time {fmtDur(b.agentMs)}
          {b.wallMs > 0 ? ` · parallelism ${(b.agentMs / b.wallMs).toFixed(1)}×` : ""}
        </Text>
        <Text tone={n === 0 ? "quiet" : "warning"}>{n === 0 ? "no gaps in the data" : `coverage: ${n} gap${n === 1 ? "" : "s"}`}</Text>
      </div>
      <Text as="p" size="xs" tone="quiet">
        Agent time is each lane&apos;s own time added up, so parallel agents count twice; wall time is the clock from start to end.
      </Text>
    </div>
  );
}

/** What these numbers can't say (spec §2f) in the reader's words, and any data the hub knows is missing. */
function Notes({ b, missing }: { b: TimeBreakdownOutput; missing: Missing | undefined }) {
  const lines: string[] = b.coverage.gaps.map((g) => `Missing: ${gapText(g)}.`);
  if (missing?.detailSince !== undefined) {
    lines.push(`Details start on ${missing.detailSince}: older commands, CI checks and findings are no longer kept, so totals before then come from daily summaries.`);
  }
  if (b.coverage.capped === true) lines.push("Capped: there were too many steps, so the workspace read only the newest ones.");
  lines.push(
    "≈ First token includes the agent's own work before the request, the network, API queueing and prefill; they can't be told apart. Thinking and output are split as streamed; each message's total is exact.",
    "≤ When several tools ran from one message, each call's own time is an upper bound; the group's time is exact and is under Other and parallel tools, whichever tools ran.",
    "split: one turn of the lead can serve several pieces of work, so its time is split equally across them. That is a rule, not a measurement.",
    "±1 s: CI checks use the start and end their CI gives, in whole seconds. Rows from different machines line up to within the network delay between them.",
    "Waiting on you runs from when an ask was published to your answer; when you first saw it isn't known.",
  );
  return (
    <section className={cx(s.notes)} aria-label="What isn't exact">
      <Text as="h3" strong>
        What isn&apos;t exact
      </Text>
      {lines.map((l) => (
        <Text key={l} as="p" size="xs" tone={l.startsWith("Missing") || l.startsWith("Capped") || l.startsWith("Detail") ? "warning" : "quiet"}>
          {l}
        </Text>
      ))}
      <Text as="p" size="xs" tone="quiet">
        Step timings are kept {b.retentionDays} days; they take {fmtBytes(b.storedBytes)} on the workspace.
      </Text>
    </section>
  );
}
