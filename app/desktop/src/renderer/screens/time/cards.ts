// What the hover cards say: the exact command, duration, exit code and output size of a span, the shares of a
// merged bar, a lane's totals and gaps, or a step of the critical path. Plain data; the timeline lays it out.
import { webHostOf } from "../../../shared/gitHost";
import {
  kindWord,
  ROLE_WORD,
  WHY,
  clockMs,
  fmtBytes,
  fmtDur,
  gapWord,
  inexact,
  markedDur,
  rangeText,
  spanTitle,
  titleIsMachineText,
  waitWords,
  type Names,
} from "./format";
import { partLabel, partOf } from "../../../shared/timeParts";
import { humanizeKey } from "../../ui";
import { fmtTokens } from "../live/format";
import { barLabel, bucketShares, ranOn, type Bar, type Model } from "./model";
import type { Span } from "./types";

export interface Card {
  readonly title: string;
  /** The title is a command, path or check name: set in mono. */
  readonly mono: boolean;
  /** The part beside the title. */
  readonly tag?: string;
  /** Quiet one-line facts, in order. */
  readonly lines: readonly string[];
  /** Lines in the warning colour: missing data. */
  readonly warnings?: readonly string[];
  readonly onPath?: boolean;
  /** Why a figure isn't exact, in a sentence. */
  readonly note?: string;
  /** What a click does. */
  readonly hint: string;
  /** "Nothing running" on the path. */
  readonly danger?: boolean;
}

const DECIDED: Record<string, string> = {
  policy: "the machine's policy, at once",
  hub_rule: "a bot tool rule",
  lead: "the lead",
};

/** What a click on one step does, in the timeline and on the critical path alike. */
const clickHint = (span: Span): string => {
  const host = span.extra?.url === undefined ? undefined : webHostOf(span.extra.url);
  if (span.extra?.url !== undefined) return `Click to open the check${host ? ` on ${host.name}` : ""}.`;
  return span.itemId !== undefined && span.threadId !== undefined ? "Click to open the transcript." : "Click to zoom to it.";
};

export const barCard = (m: Model, row: number, bar: Bar, names: Names, nowMs: number): Card => {
  const r = m.rows[row];
  if (bar.n > 1) {
    const { total, share } = bucketShares(m, bar);
    return {
      title: `${bar.n} spans, mostly ${barLabel(bar)} (${share}%)`,
      mono: false,
      lines: [`${fmtDur(total)} · ${clockMs(bar.start)} to ${clockMs(bar.end)}`],
      note: "Too short to draw one by one at this zoom.",
      hint: "Click to zoom in.",
    };
  }
  const span = m.spans[m.itemSpan[bar.first] ?? -1];
  if (span === undefined || r === undefined) return { title: "", mono: false, lines: [], hint: "" };
  const part = partOf(span.kind, span.cat);
  const parallel = m.parallel.has(span.id);
  const end = span.endMs;
  const mark = inexact(span, names, parallel);
  const facts = [r.name, markedDur((end ?? nowMs) - span.startMs, mark?.mark)];
  if (span.exitCode !== undefined) facts.push(`exit ${span.exitCode}`);
  if (span.outBytes !== undefined) facts.push(`${fmtBytes(span.outBytes)} output`);
  if (span.status === "failed" && span.exitCode === undefined) facts.push("failed");
  if (span.status === "cancelled") facts.push("cancelled");
  if (span.status === "incomplete") facts.push("cut short");
  const lines = [facts.join(" · "), end === undefined ? `since ${clockMs(span.startMs)}, still running` : `${clockMs(span.startMs)} to ${clockMs(end)}`];
  const parent = span.parent === undefined ? undefined : m.spans[m.byId.get(span.parent) ?? -1];
  if (parent?.kind === "model.message") {
    const phases = (m.children.get(parent.id) ?? []).map((c) => {
      const s = m.spans[c];
      return s === undefined ? "" : `${kindWord(s.kind)} ${fmtDur((s.endMs ?? nowMs) - s.startMs)}`;
    });
    lines.push(`message ${fmtDur((parent.endMs ?? nowMs) - parent.startMs)} · ${phases.join(" · ")}`);
    const x = parent.extra;
    const tok = [
      ...(x?.outputTokens === undefined ? [] : [`${x.outputTokens} output tokens`]),
      ...(x?.thinkingTokens === undefined ? [] : [`${x.thinkingTokens} thinking (exact)`]),
      ...(x?.stopReason === undefined ? [] : [`stopped: ${x.stopReason}`]),
    ];
    if (tok.length > 0) lines.push(tok.join(" · "));
  }
  if (span.kind === "tools.parallel") {
    const kids = m.children.get(span.id) ?? [];
    lines.push(`${kids.length} calls at once; the group's time is exact`);
    for (const c of kids.slice(0, 6)) {
      const s = m.spans[c];
      if (s !== undefined) lines.push(`≤ ${fmtDur((s.endMs ?? nowMs) - s.startMs)}  ${spanTitle(s, humanizeKey)}`);
    }
  }
  const x = span.extra;
  if (x?.decidedBy !== undefined) {
    lines.push(`answered by ${x.decidedBy === "human" ? (x.answeredBy === undefined ? "you" : `you (${x.answeredBy})`) : (DECIDED[x.decidedBy] ?? x.decidedBy)}`);
  }
  if (x?.httpStatus !== undefined) {
    lines.push(`retried on HTTP ${x.httpStatus}${x.statedDelayMs === undefined ? "" : ` · told to wait ${fmtDur(x.statedDelayMs)}`}`);
  }
  const waited = waitWords(span);
  if (waited !== undefined) lines.push(waited);
  // The hub's exact reason as well, where the agents list's words put it differently ("machine cap: 1 of 1 running…").
  if (waited !== undefined && x?.reason !== undefined && !waited.includes(x.reason.trim())) lines.push(x.reason);
  if (x?.runnerMs !== undefined) lines.push(`the agent's own figure: ${fmtDur(x.runnerMs)}`);
  return {
    title: spanTitle(span, humanizeKey),
    mono: titleIsMachineText(span),
    ...(part === undefined ? {} : { tag: partLabel(part) }),
    lines,
    onPath: bar.onPath,
    ...(mark === undefined ? {} : { note: mark.why }),
    hint: clickHint(span),
  };
};

/** `tokens`: the lane's output tokens, live while it runs, else measured (`Row.outputTokens`). */
export const laneCard = (m: Model, row: number, tokens: number): Card => {
  const r = m.rows[row];
  if (r === undefined) return { title: "", mono: false, lines: [], hint: "" };
  const title = r.kind === "lead" ? "The bot's lead" : r.role !== undefined && r.kind !== "other" ? `${ROLE_WORD[r.role]}: ${r.name}` : r.name;
  const lines = [`${r.to - r.from} spans · ${fmtDur(r.agentMs)} of agent time`];
  const who = [ranOn(r), tokens > 0 ? `${fmtTokens(tokens)} output tokens` : undefined].filter((x) => x !== undefined);
  if (who.length > 0) lines.push(who.join(" · "));
  if (r.summary !== "") lines.push(r.summary);
  const warnings = r.gaps.slice(0, 4).map(([a, b, why]) => `${gapWord(why)} ${rangeText(a, b)}`);
  return {
    title,
    mono: r.kind === "check",
    lines,
    warnings,
    ...(r.kind === "lead" ? { note: `${WHY.lead} This lane shows this work's share.` } : {}),
    hint: r.to > r.from ? "Click to zoom to this lane." : "Nothing to zoom to.",
  };
};

export const pathCard = (m: Model, seg: number): Card => {
  const s = m.path[seg];
  if (s === undefined) return { title: "", mono: false, lines: [], hint: "" };
  const when = `${fmtDur(s.end - s.start)} · ${clockMs(s.start)} to ${clockMs(s.end)}`;
  if (s.part === undefined) {
    return {
      title: "Nothing running",
      mono: false,
      danger: true,
      lines: [when],
      note: "Nothing recorded covers this stretch of the path, which usually means missing data rather than a real pause.",
      hint: "Click to zoom to it.",
    };
  }
  const row = s.row === undefined ? undefined : m.rows[s.row];
  const span = s.span === undefined ? undefined : m.spans[s.span];
  const who = row === undefined ? "" : `${row.name} · `;
  return {
    title: s.label ?? kindWord(s.kind),
    mono: s.label !== undefined,
    tag: partLabel(s.part),
    lines: [`${who}${when}`],
    note: "On the critical path: the work's wall time is these steps end to end.",
    hint: span === undefined ? "Click to zoom to it." : clickHint(span),
  };
};
