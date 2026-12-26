// Exact, associative summaries for finished hours (`time_project_hours`) and finished UTC days (`time_project_days`).
// The same build and merge functions serve hour folding, day folding, live partial/boundary hours, and read-time merging
// across All bots, one machine, one bot, lead scope, and any role filter.
import type { CommandStat, HumanWait, InsightRule, RepeatStat } from "fleetd/contracts";
import { FULL_SUITE_MIN_RUNS, FULL_SUITE_MIN_TOTAL, MAX_SPAN_IDS, REPEAT_MIN_RUNS, SLOW_MIN_TOTAL, SLOW_TOP } from "fleetd/hub/time/rules";
import { p50 } from "fleetd/hub/time/stats";
import { headUtf16 } from "./store.ts";

export const MAX_HOUR_COMMANDS = 8_192;
export const MAX_HOUR_CI = 2_048;
export const MAX_HOUR_GAPS = 256;

export type Bucket = {
  kind: number;
  profile: string | null;
  role?: string | null;
  n: number;
  ms: number;
  live: number;
  tokens: number;
};

/** Raw detail row from `time_spans` for kinds 10, 12, 17, 40, 41, 54, 61. */
export type DetailSpanRow = {
  id: string;
  kind: string;
  start_ms: string;
  end_ms: string | null;
  machine_id: string | null;
  project_id: string | null;
  workstream_id: string | null;
  thread_id: string | null;
  task_id: string | null;
  label_id: string | null;
  exit_code: string | null;
  status: string;
  role: string | null;
  lane: string;
  src_key: string;
  extra: string | null;
};

/** Per-(label_id, role) stats for Breakdown `topCommands`. */
export type LabelAgg = [
  labelId: number,
  role: string | null,
  n: number,
  totalMs: number,
  maxMs: number,
  failed: number,
  firstId: number,
  durs: number[],
  openStarts?: number[],
];

/** One consecutive identical-label run in a thread (Breakdown `repeated`). */
export type RepRun = [
  labelId: number,
  taskId: string | null,
  n: number,
  totalMs: number,
  live: number,
];

/**
 * One thread's folded sequence for Breakdown `repeated`.
 * mode 0: uniform role across the thread in this slice (applies to both unfiltered and `role === r`)
 * mode 1: mixed roles, unfiltered sequence (applies only when `role === undefined`)
 * mode 2: mixed roles, single-role sequence (applies only when `role === r`)
 */
export type RepSeq = [
  threadId: string,
  role: string | null,
  mode: 0 | 1 | 2,
  firstMs: number,
  lastMs: number,
  first: RepRun | null,
  last: RepRun | null,
  one: 0 | 1,
  done: RepRun[],
];

/** Compact CI check row: [startMs, endMs, workstreamId, checkName, role]. */
export type CiEntry = [number, number | null, string | null, string | null, string | null];

/** Closed human wait aggregate per role: [role, n, totalMs, longestId, longestMs, longestLabel]. */
export type WaitAgg = [string | null, number, number, number, number, string | null];

/** Open human wait row: [id, startMs, label, role]. */
export type OpenWait = [number, number, string | null, string | null];

/** Compact gap row: [id, startMs, endMs, lane, machineId, srcKey, count, role]. */
export type GapEntry = [number, number, number | null, string, string | null, string, number | null, string | null];

export type HourExtras = {
  n: number;
  cmdN: number;
  labels: LabelAgg[] | false;
  rep: RepSeq[] | false;
  ci: CiEntry[] | false;
  waits: WaitAgg[];
  openWaits?: OpenWait[];
  gaps: GapEntry[] | false;
};

/** Flat pairs `[startMs0, id0, startMs1, id1, ...]` to avoid per-pair JSONB array container overhead. */
export type FlatSpans = number[];

/** Per-label aggregate for Insights (`slow_commands` & `full_suite_repeat`). Span IDs are fetched on demand for the <= 15 fired labels via `time_spans_by_label`. */
export type InsLabel = [
  labelId: number,
  n: number,
  totalMs: number,
  durs: number[],
  bashN: number,
  bashMs: number,
  bashNoEdit: number,
  open?: number[], // flat [startMs, kind, ...]
];

/** Streak for `repeat_no_change`: [n, totalMs, live, taskId, flatSpans (<= 200 pairs or null for interior n < 3)]. */
export type InsStreak = [number, number, number, string | null, FlatSpans | null];

/**
 * Per-label entry inside a thread for Insights.
 * Length 3 (when thread has no edit in slice): [labelId, flags (bit0=firstHasBash, bit1=lastHasBash), onlyStreak]
 * Length 5 (when thread has an edit in slice): [labelId, flags, first, last, best]
 */
export type InsThreadLabel =
  | [labelId: number, flags: number, only: InsStreak]
  | [labelId: number, flags: number, first: InsStreak | null, last: InsStreak | null, best: InsStreak];

/** One thread's Insights monoid: [threadId, hasEdit, firstMs, lastMs, labels]. */
export type InsThread = [string, 0 | 1, number, number, InsThreadLabel[]];

export type InsCore = {
  cmdN: number;
  labels: InsLabel[];
  threads: InsThread[];
};

export type HourInsights = InsCore & {
  allLead?: true;
  lead?: InsCore;
};

export type LabelInfo = { text: string; family: string; isFullSuite: boolean };

export type InsightCandidate = {
  rule: InsightRule;
  key: string;
  fired: boolean;
  label: string;
  /** Contributing `label_id`s when built from summaries (used to fetch `spanIds` on demand only for the fired winners). */
  labelIds?: number[];
  threadId?: string;
  taskId?: string;
  numbers: [string, number][];
  /** (startMs, id) pairs; sorted and deduped lazily when materializing the <= 30 winners. */
  spans: [number, number][];
  weight: number;
};

export const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function parseExtraObj(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Merge two sorted flat `[startMs, id, ...]` span arrays, deduped, capped at `MAX_SPAN_IDS` pairs. */
export function mergeFlatSpans(a: readonly number[], b: readonly number[]): FlatSpans {
  const maxLen = MAX_SPAN_IDS * 2;
  if (a.length === 0) return b.length <= maxLen ? [...b] : b.slice(0, maxLen);
  if (b.length === 0) return a.length <= maxLen ? [...a] : a.slice(0, maxLen);
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (out.length < maxLen && (i < a.length || j < b.length)) {
    let s: number;
    let id: number;
    if (j >= b.length) {
      s = a[i++]!;
      id = a[i++]!;
    } else if (i >= a.length) {
      s = b[j++]!;
      id = b[j++]!;
    } else {
      const as = a[i]!;
      const aid = a[i + 1]!;
      const bs = b[j]!;
      const bid = b[j + 1]!;
      const c = as - bs || aid - bid;
      if (c < 0) {
        s = as;
        id = aid;
        i += 2;
      } else if (c > 0) {
        s = bs;
        id = bid;
        j += 2;
      } else {
        s = as;
        id = aid;
        i += 2;
        j += 2;
      }
    }
    const len = out.length;
    if (len === 0 || out[len - 2] !== s || out[len - 1] !== id) {
      out.push(s, id);
    }
  }
  return out;
}

function unflattenSpans(flat: readonly number[] | null): [number, number][] {
  if (!flat || flat.length === 0) return [];
  const out: [number, number][] = new Array(flat.length >> 1);
  for (let i = 0, j = 0; i < flat.length; i += 2, j++) out[j] = [flat[i]!, flat[i + 1]!];
  return out;
}

function rebaseRun(r: RepRun | null, delta: number): RepRun | null {
  if (!r) return null;
  return r[4] === 0 || delta === 0 ? [r[0], r[1], r[2], r[3], r[4]] : [r[0], r[1], r[2], r[3] + r[4] * delta, r[4]];
}

function foldRepSeq(
  a: { first: RepRun | null; last: RepRun | null; one: 0 | 1; done: RepRun[] },
  b: { first: RepRun | null; last: RepRun | null; one: 0 | 1; done: RepRun[] },
): { first: RepRun | null; last: RepRun | null; one: 0 | 1; done: RepRun[] } {
  const repeated = (r: RepRun | null): RepRun[] => (r && r[2] >= 3 ? [r] : []);
  if (a.last && b.first && a.last[0] === b.first[0]) {
    const joined: RepRun = [a.last[0], a.last[1], a.last[2] + b.first[2], a.last[3] + b.first[3], a.last[4] + b.first[4]];
    if (a.one && b.one) return { first: joined, last: joined, one: 1, done: [] };
    if (a.one) return { first: joined, last: b.last, one: 0, done: [...b.done] };
    if (b.one) return { first: a.first, last: joined, one: 0, done: [...a.done] };
    return { first: a.first, last: b.last, one: 0, done: [...a.done, ...repeated(joined), ...b.done] };
  }
  return {
    first: a.first,
    last: b.last,
    one: 0,
    done: [...a.done, ...(a.one ? [] : repeated(a.last)), ...(b.one ? [] : repeated(b.first)), ...b.done],
  };
}

function buildThreadRep(
  rs: { id: number; kind: number; startMs: number; endMs: number | null; labelId: number | null; taskId: string | null }[],
  baseMs: number,
): { firstMs: number; lastMs: number; first: RepRun | null; last: RepRun | null; one: 0 | 1; done: RepRun[] } {
  rs.sort((a, b) => a.startMs - b.startMs || a.id - b.id);
  const tokens: (RepRun | null)[] = [];
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i]!;
    if (r.kind === 12 || r.labelId === null) {
      tokens.push(null);
      continue;
    }
    const ms = r.endMs === null ? baseMs - r.startMs : Math.max(r.endMs - r.startMs, 0);
    const live = r.endMs === null ? 1 : 0;
    const prev = tokens[tokens.length - 1];
    if (prev && prev[0] === r.labelId) {
      prev[2] += 1;
      prev[3] += ms;
      prev[4] += live;
    } else {
      tokens.push([r.labelId, r.taskId, 1, ms, live]);
    }
  }
  const first = tokens[0] ?? null;
  const last = tokens[tokens.length - 1] ?? null;
  const one: 0 | 1 = tokens.length === 1 && first !== null ? 1 : 0;
  const done: RepRun[] = [];
  for (let i = 1; i < tokens.length - 1; i++) {
    const t = tokens[i];
    if (t && t[2] >= 3) done.push(t);
  }
  return { firstMs: rs[0]!.startMs, lastMs: rs[rs.length - 1]!.startMs, first, last, one, done };
}

/** Build `HourExtras` from detail rows (`kind IN (10, 12, 17, 40, 41, 54, 61)`) for one slice (bot-hour or live slice). */
export function buildExtras(rows: readonly DetailSpanRow[], totalN: number, baseMs: number, hasSplitThread = false, enforceCap = true): HourExtras {
  let cmdN = 0;
  const labelMap = new Map<string, LabelAgg>();
  const repByThread = new Map<
    string,
    { id: number; kind: number; startMs: number; endMs: number | null; labelId: number | null; taskId: string | null; role: string | null }[]
  >();
  const ci: CiEntry[] = [];
  let ciOverflow = false;
  const waitMap = new Map<string, WaitAgg>();
  const openWaits: OpenWait[] = [];
  const gaps: GapEntry[] = [];
  let gapsOverflow = false;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const kind = Number(r.kind);
    const id = Number(r.id);
    const startMs = Number(r.start_ms);
    const endMs = r.end_ms === null ? null : Number(r.end_ms);
    const role = r.role;

    if (kind === 10 || kind === 12 || kind === 17) {
      cmdN += 1;
      if (!enforceCap || cmdN <= MAX_HOUR_COMMANDS) {
        const labelId = r.label_id === null ? null : Number(r.label_id);
        if ((kind === 10 || kind === 17) && labelId !== null) {
          const lkey = `${labelId}\0${role === null ? "" : `r:${role}`}`;
          const failed = (r.exit_code !== null && Number(r.exit_code) !== 0) || Number(r.status) === 1 ? 1 : 0;
          let agg = labelMap.get(lkey);
          if (!agg) {
            agg = [labelId, role, 0, 0, 0, 0, id, []];
            labelMap.set(lkey, agg);
          } else if (id < agg[6]) {
            agg[6] = id;
          }
          agg[2] += 1;
          agg[5] += failed;
          if (endMs === null) {
            if (!agg[8]) agg[8] = [];
            agg[8].push(startMs);
          } else {
            const d = Math.max(endMs - startMs, 0);
            agg[3] += d;
            if (d > agg[4]) agg[4] = d;
            agg[7].push(d);
          }
        }
        if (r.thread_id !== null && !hasSplitThread) {
          let list = repByThread.get(r.thread_id);
          if (!list) {
            list = [];
            repByThread.set(r.thread_id, list);
          }
          list.push({ id, kind, startMs, endMs, labelId, taskId: r.task_id, role });
        }
      }
      continue;
    }

    if (kind === 54) {
      if (!ciOverflow) {
        if (enforceCap && ci.length >= MAX_HOUR_CI) {
          ciOverflow = true;
          ci.length = 0;
        } else {
          const ex = parseExtraObj(r.extra);
          const chk = typeof ex.check === "string" ? ex.check : null;
          ci.push([startMs, endMs, r.workstream_id, chk, role]);
        }
      }
      continue;
    }

    if (kind === 40 || kind === 41) {
      const ex = parseExtraObj(r.extra);
      if (kind === 40 && ex.decidedBy !== "human") continue;
      const label = ex.key !== undefined ? headUtf16(String(ex.key), 200) : typeof ex.tool === "string" ? ex.tool : null;
      if (endMs === null) {
        openWaits.push([id, startMs, label, role]);
      } else {
        const d = Math.max(endMs - startMs, 0);
        const wkey = role === null ? "" : `r:${role}`;
        let w = waitMap.get(wkey);
        if (!w) {
          waitMap.set(wkey, [role, 1, d, id, d, label]);
        } else {
          w[1] += 1;
          w[2] += d;
          if (d > w[4] || (d === w[4] && id < w[3])) {
            w[3] = id;
            w[4] = d;
            w[5] = label;
          }
        }
      }
      continue;
    }

    if (kind === 61) {
      if (!gapsOverflow) {
        if (enforceCap && gaps.length >= MAX_HOUR_GAPS) {
          gapsOverflow = true;
          gaps.length = 0;
        } else {
          const ex = parseExtraObj(r.extra);
          const count = typeof ex.count === "number" ? ex.count : null;
          gaps.push([id, startMs, endMs, r.lane, r.machine_id, r.src_key, count, role]);
        }
      }
    }
  }

  const cmdOverflow = enforceCap && cmdN > MAX_HOUR_COMMANDS;
  let rep: RepSeq[] | false = cmdOverflow || hasSplitThread ? false : [];
  if (rep !== false) {
    for (const [threadId, rs] of repByThread) {
      const roles = new Set<string | null>();
      for (let i = 0; i < rs.length; i++) roles.add(rs[i]!.role);
      if (roles.size === 1) {
        const onlyRole = rs[0]!.role;
        const seq = buildThreadRep(rs, baseMs);
        rep.push([threadId, onlyRole, 0, seq.firstMs, seq.lastMs, seq.first, seq.last, seq.one, seq.done]);
      } else {
        const allSeq = buildThreadRep([...rs], baseMs);
        rep.push([threadId, null, 1, allSeq.firstMs, allSeq.lastMs, allSeq.first, allSeq.last, allSeq.one, allSeq.done]);
        for (const rVal of roles) {
          if (rVal === null) continue;
          const filtered = rs.filter((x) => x.role === rVal);
          const rSeq = buildThreadRep(filtered, baseMs);
          rep.push([threadId, rVal, 2, rSeq.firstMs, rSeq.lastMs, rSeq.first, rSeq.last, rSeq.one, rSeq.done]);
        }
      }
    }
  }

  const out: HourExtras = {
    n: totalN,
    cmdN,
    labels: cmdOverflow ? false : [...labelMap.values()],
    rep,
    ci: ciOverflow ? false : ci,
    waits: [...waitMap.values()],
    gaps: gapsOverflow ? false : gaps,
  };
  if (openWaits.length > 0) out.openWaits = openWaits;
  return out;
}

function buildInsCore(
  rows: readonly { id: number; kind: number; startMs: number; endMs: number | null; threadId: string | null; taskId: string | null; labelId: number | null }[],
  baseMs: number,
): InsCore {
  const labelMap = new Map<
    number,
    {
      n: number;
      totalMs: number;
      durs: number[];
      bashN: number;
      bashMs: number;
      bashNoEdit: number;
      open: number[];
    }
  >();
  const byThread = new Map<string, typeof rows[number][]>();

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.kind === 12) {
      if (r.threadId !== null) {
        let list = byThread.get(r.threadId);
        if (!list) {
          list = [];
          byThread.set(r.threadId, list);
        }
        list.push(r);
      }
      continue;
    }
    if (r.labelId === null) continue;
    let entry = labelMap.get(r.labelId);
    if (!entry) {
      entry = { n: 0, totalMs: 0, durs: [], bashN: 0, bashMs: 0, bashNoEdit: 0, open: [] };
      labelMap.set(r.labelId, entry);
    }
    entry.n += 1;
    if (r.kind === 10) entry.bashN += 1;
    if (r.endMs === null) {
      entry.open.push(r.startMs, r.kind);
    } else {
      const d = Math.max(r.endMs - r.startMs, 0);
      entry.totalMs += d;
      entry.durs.push(d);
      if (r.kind === 10) entry.bashMs += d;
    }
    if (r.threadId !== null) {
      let list = byThread.get(r.threadId);
      if (!list) {
        list = [];
        byThread.set(r.threadId, list);
      }
      list.push(r);
    }
  }

  const maxFlat = MAX_SPAN_IDS * 2;
  const threads: InsThread[] = [];
  for (const [threadId, items] of byThread) {
    items.sort((a, b) => a.startMs - b.startMs || (a.kind === 12 ? 1 : 0) - (b.kind === 12 ? 1 : 0) || a.id - b.id);
    const firstMs = items[0]!.startMs;
    const lastMs = items[items.length - 1]!.startMs;
    let epoch = 0;
    const lastBashEpoch = new Map<number, number>();
    const firstHasBash = new Set<number>();
    const streakMap = new Map<
      number,
      { curEpoch: number; first: InsStreak | null; cur: InsStreak; best: InsStreak }
    >();

    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      if (it.kind === 12) {
        epoch += 1;
        continue;
      }
      const lid = it.labelId!;
      if (it.kind === 10) {
        const prevB = lastBashEpoch.get(lid);
        if (prevB !== undefined && prevB === epoch) {
          const le = labelMap.get(lid);
          if (le) le.bashNoEdit += 1;
        }
        if (epoch === 0) firstHasBash.add(lid);
        lastBashEpoch.set(lid, epoch);
      }
      const ms = it.endMs === null ? baseMs - it.startMs : Math.max(it.endMs - it.startMs, 0);
      const live = it.endMs === null ? 1 : 0;
      let st = streakMap.get(lid);
      if (!st) {
        const cur: InsStreak = [1, ms, live, it.taskId, [it.startMs, it.id]];
        st = { curEpoch: epoch, first: epoch === 0 ? cur : null, cur, best: cur };
        streakMap.set(lid, st);
      } else {
        if (st.curEpoch !== epoch) {
          st.curEpoch = epoch;
          st.cur = [1, ms, live, it.taskId, [it.startMs, it.id]];
        } else {
          st.cur[0] += 1;
          st.cur[1] += ms;
          st.cur[2] += live;
          if (st.cur[4] && st.cur[4].length < maxFlat) st.cur[4].push(it.startMs, it.id);
        }
        if (st.cur[0] > st.best[0]) st.best = st.cur;
      }
    }

    const hasEdit: 0 | 1 = epoch > 0 ? 1 : 0;
    const tLabels: InsThreadLabel[] = [];
    for (const [lid, st] of streakMap) {
      const last = st.curEpoch === epoch ? st.cur : null;
      const fBash = firstHasBash.has(lid) ? 1 : 0;
      const lBash = lastBashEpoch.get(lid) === epoch ? 2 : 0;
      const flags = fBash | lBash;
      if (hasEdit === 0) {
        tLabels.push([lid, flags, st.best]);
      } else {
        // Interior streaks strictly between edits with n < 3 can never fire and can never combine across boundaries.
        // Drop them to keep the summaries small; a comparison that needs them reads the few threads that fired instead.
        if (st.first === null && last === null && st.best[0] < REPEAT_MIN_RUNS) continue;
        const best: InsStreak =
          st.best[0] < REPEAT_MIN_RUNS && st.best !== st.first && st.best !== last
            ? [st.best[0], st.best[1], st.best[2], st.best[3], null]
            : st.best;
        tLabels.push([lid, flags, st.first, last, best]);
      }
    }
    threads.push([threadId, hasEdit, firstMs, lastMs, tLabels]);
  }

  const labels: InsLabel[] = [];
  for (const [lid, e] of labelMap) {
    const item: InsLabel = [lid, e.n, e.totalMs, e.durs, e.bashN, e.bashMs, e.bashNoEdit];
    if (e.open.length > 0) item.push(e.open);
    labels.push(item);
  }

  return { cmdN: rows.length, labels, threads };
}

/** Build `HourInsights` from `kind IN (10, 12, 17)` rows for one bot-hour or live slice. Returns `false` if overflowed. */
export function buildInsights(rows: readonly DetailSpanRow[], baseMs: number, enforceCap = true): HourInsights | false {
  const cmds: { id: number; kind: number; startMs: number; endMs: number | null; threadId: string | null; taskId: string | null; labelId: number | null; role: string | null }[] = [];
  let leadCount = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const kind = Number(r.kind);
    if (kind !== 10 && kind !== 12 && kind !== 17) continue;
    if (r.role === "lead") leadCount += 1;
    cmds.push({
      id: Number(r.id),
      kind,
      startMs: Number(r.start_ms),
      endMs: r.end_ms === null ? null : Number(r.end_ms),
      threadId: r.thread_id,
      taskId: r.task_id,
      labelId: r.label_id === null ? null : Number(r.label_id),
      role: r.role,
    });
  }
  if (enforceCap && cmds.length > MAX_HOUR_COMMANDS) return false;
  const core = buildInsCore(cmds, baseMs);
  if (leadCount === 0) return core;
  if (leadCount === cmds.length) return { ...core, allLead: true };
  const leadCmds = cmds.filter((c) => c.role === "lead");
  return { ...core, lead: buildInsCore(leadCmds, baseMs) };
}

/** Merge `Bucket[]` across hours into a single day (rebasing open spans to `targetBaseMs`). */
export function mergeBuckets(parts: readonly [baseMs: number, buckets: readonly Bucket[]][], targetBaseMs: number): Bucket[] {
  const by = new Map<string, Bucket>();
  for (const [baseMs, list] of parts) {
    const delta = targetBaseMs - baseMs;
    for (let i = 0; i < list.length; i++) {
      const b = list[i]!;
      const role = b.role ?? null;
      const key = `${b.kind}\0${b.profile === null ? "" : `p:${b.profile}`}\0${role === null ? "" : `r:${role}`}`;
      const ms = b.ms + b.live * delta;
      let cur = by.get(key);
      if (!cur) {
        by.set(key, { kind: b.kind, profile: b.profile, role, n: b.n, ms, live: b.live, tokens: b.tokens });
      } else {
        cur.n += b.n;
        cur.ms += ms;
        cur.live += b.live;
        cur.tokens += b.tokens;
      }
    }
  }
  return [...by.values()];
}

/**
 * Merges `HourExtras`, given oldest first, into one at `targetBaseMs`: a bot's hours into its finished day, or the
 * slices of a read. A component that overflowed in any part is `false` in `merged`, and `repOverlap` says two parts'
 * runs of one thread overlap in time: the caller then falls back to the spans.
 */
export function mergeExtras(
  parts: readonly [baseMs: number, extras: HourExtras][],
  targetBaseMs: number,
  roleFilter?: string,
): { merged: HourExtras; repOverlap: boolean } {
  let totalN = 0;
  let cmdN = 0;
  let labelsOverflow = false;
  let repOverflow = false;
  let ciOverflow = false;
  let gapsOverflow = false;
  let repOverlap = false;

  const labelMap = new Map<string, LabelAgg>();
  // Runs of repeated commands: with a role filter, one entry per thread is enough; without one, a thread's modes and
  // roles stay apart (see the merge per thread below).
  const repMap = new Map<string, { threadId: string; role: string | null; mode: 0 | 1 | 2; firstMs: number; lastMs: number; first: RepRun | null; last: RepRun | null; one: 0 | 1; done: RepRun[] }>();
  const ci: CiEntry[] = [];
  const waitMap = new Map<string, WaitAgg>();
  const openWaits: OpenWait[] = [];
  const gaps: GapEntry[] = [];

  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const [baseMs, ex] = parts[pIdx]!;
    const delta = targetBaseMs - baseMs;
    totalN += ex.n;
    cmdN += ex.cmdN;

    if (ex.labels === false) labelsOverflow = true;
    else if (!labelsOverflow) {
      for (let i = 0; i < ex.labels.length; i++) {
        const l = ex.labels[i]!;
        if (roleFilter !== undefined && l[1] !== roleFilter) continue;
        const lkey = `${l[0]}\0${l[1] === null ? "" : `r:${l[1]}`}`;
        let cur = labelMap.get(lkey);
        if (!cur) {
          const copy: LabelAgg = [l[0], l[1], l[2], l[3], l[4], l[5], l[6], [...l[7]]];
          if (l[8] && l[8].length > 0) copy.push([...l[8]]);
          labelMap.set(lkey, copy);
        } else {
          cur[2] += l[2];
          cur[3] += l[3];
          if (l[4] > cur[4]) cur[4] = l[4];
          cur[5] += l[5];
          if (l[6] < cur[6]) cur[6] = l[6];
          for (let j = 0; j < l[7].length; j++) cur[7].push(l[7][j]!);
          if (l[8] && l[8].length > 0) {
            if (!cur[8]) cur[8] = [];
            for (let j = 0; j < l[8].length; j++) cur[8].push(l[8][j]!);
          }
        }
      }
    }

    if (ex.rep === false) repOverflow = true;
    else if (!repOverflow) {
      // Group incoming sequences by key. Note: if parts are in ascending time order, a thread may appear across hours.
      // When roleFilter is passed (read time), filter down to matching sequences and fold by threadId alone.
      for (let i = 0; i < ex.rep.length; i++) {
        const s = ex.rep[i]!;
        const [threadId, rVal, mode, firstMs, lastMs, first, last, one, done] = s;
        if (roleFilter !== undefined) {
          if (mode === 1 || rVal !== roleFilter) continue;
        }
        const rFirst = rebaseRun(first, delta);
        const rLast = rebaseRun(last, delta);
        const rDone = done.map((d) => rebaseRun(d, delta)!);
        const key = roleFilter !== undefined ? threadId : `${threadId}\0${mode === 2 ? `2:${rVal ?? ""}` : "all"}`;
        // Without a role filter a thread may have one role in one hour and another, or several, in the next. The merge
        // per thread below handles that.
        if (roleFilter !== undefined) {
          const prev = repMap.get(key);
          if (!prev) {
            repMap.set(key, { threadId, role: rVal, mode: 0, firstMs, lastMs, first: rFirst, last: rLast, one, done: rDone });
          } else {
            if (firstMs < prev.lastMs) repOverlap = true;
            const folded = foldRepSeq(prev, { first: rFirst, last: rLast, one, done: rDone });
            prev.first = folded.first;
            prev.last = folded.last;
            prev.one = folded.one;
            prev.done = folded.done;
            prev.firstMs = Math.min(prev.firstMs, firstMs);
            prev.lastMs = Math.max(prev.lastMs, lastMs);
          }
        } else {
          // Handled by the merge per thread below.
          void key;
        }
      }
    }

    if (ex.ci === false) ciOverflow = true;
    else if (!ciOverflow) {
      for (let i = 0; i < ex.ci.length; i++) {
        const c = ex.ci[i]!;
        if (roleFilter !== undefined && c[4] !== roleFilter) continue;
        ci.push(c);
      }
    }

    for (let i = 0; i < ex.waits.length; i++) {
      const w = ex.waits[i]!;
      if (roleFilter !== undefined && w[0] !== roleFilter) continue;
      const wkey = w[0] === null ? "" : `r:${w[0]}`;
      let cur = waitMap.get(wkey);
      if (!cur) {
        waitMap.set(wkey, [w[0], w[1], w[2], w[3], w[4], w[5]]);
      } else {
        cur[1] += w[1];
        cur[2] += w[2];
        if (w[4] > cur[4] || (w[4] === cur[4] && w[3] < cur[3])) {
          cur[3] = w[3];
          cur[4] = w[4];
          cur[5] = w[5];
        }
      }
    }
    if (ex.openWaits) {
      for (let i = 0; i < ex.openWaits.length; i++) {
        const ow = ex.openWaits[i]!;
        if (roleFilter !== undefined && ow[3] !== roleFilter) continue;
        openWaits.push(ow);
      }
    }

    if (ex.gaps === false) gapsOverflow = true;
    else if (!gapsOverflow) {
      for (let i = 0; i < ex.gaps.length; i++) {
        const g = ex.gaps[i]!;
        if (roleFilter !== undefined && g[7] !== roleFilter) continue;
        gaps.push(g);
      }
    }
  }

  let repOut: RepSeq[] | false = repOverflow ? false : [];
  if (!repOverflow) {
    if (roleFilter !== undefined) {
      repOut = [...repMap.values()].map((v): RepSeq => [v.threadId, v.role, v.mode, v.firstMs, v.lastMs, v.first, v.last, v.one, v.done]);
    } else {
      // Preserve both unfiltered AND per-role sequences accurately when folding hours into a day (or reading unfiltered).
      // Collect per thread: all-roles sequence pieces + per-role sequence pieces.
      type Piece = { firstMs: number; lastMs: number; first: RepRun | null; last: RepRun | null; one: 0 | 1; done: RepRun[] };
      const allPieces = new Map<string, { roles: Set<string | null>; hasMixed: boolean; list: Piece[] }>();
      const rolePieces = new Map<string, Map<string, Piece[]>>();
      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const [baseMs, ex] = parts[pIdx]!;
        if (ex.rep === false) continue;
        const delta = targetBaseMs - baseMs;
        for (let i = 0; i < ex.rep.length; i++) {
          const [threadId, rVal, mode, firstMs, lastMs, first, last, one, done] = ex.rep[i]!;
          const piece: Piece = { firstMs, lastMs, first: rebaseRun(first, delta), last: rebaseRun(last, delta), one, done: done.map((d) => rebaseRun(d, delta)!) };
          if (mode === 0 || mode === 1) {
            let entry = allPieces.get(threadId);
            if (!entry) {
              entry = { roles: new Set(), hasMixed: false, list: [] };
              allPieces.set(threadId, entry);
            }
            if (mode === 1) entry.hasMixed = true;
            else entry.roles.add(rVal);
            entry.list.push(piece);
          }
          if (mode === 0 || mode === 2) {
            if (rVal !== null) {
              let byRole = rolePieces.get(threadId);
              if (!byRole) {
                byRole = new Map();
                rolePieces.set(threadId, byRole);
              }
              let rlist = byRole.get(rVal);
              if (!rlist) {
                rlist = [];
                byRole.set(rVal, rlist);
              }
              rlist.push(piece);
            }
          }
        }
      }
      const foldPieces = (list: Piece[]): Piece => {
        if (list.length > 1) list.sort((a, b) => a.firstMs - b.firstMs || a.lastMs - b.lastMs);
        let acc = list[0]!;
        for (let i = 1; i < list.length; i++) {
          const next = list[i]!;
          if (next.firstMs < acc.lastMs) repOverlap = true;
          const f = foldRepSeq(acc, next);
          acc = { firstMs: Math.min(acc.firstMs, next.firstMs), lastMs: Math.max(acc.lastMs, next.lastMs), ...f };
        }
        return acc;
      };
      const out: RepSeq[] = [];
      for (const [threadId, entry] of allPieces) {
        const foldedAll = foldPieces(entry.list);
        if (!entry.hasMixed && entry.roles.size === 1) {
          const onlyRole = [...entry.roles][0]!;
          out.push([threadId, onlyRole, 0, foldedAll.firstMs, foldedAll.lastMs, foldedAll.first, foldedAll.last, foldedAll.one, foldedAll.done]);
        } else {
          out.push([threadId, null, 1, foldedAll.firstMs, foldedAll.lastMs, foldedAll.first, foldedAll.last, foldedAll.one, foldedAll.done]);
          const byRole = rolePieces.get(threadId);
          if (byRole) {
            for (const [rVal, rlist] of byRole) {
              const foldedR = foldPieces(rlist);
              out.push([threadId, rVal, 2, foldedR.firstMs, foldedR.lastMs, foldedR.first, foldedR.last, foldedR.one, foldedR.done]);
            }
          }
        }
      }
      repOut = out;
    }
  }

  const merged: HourExtras = {
    n: totalN,
    cmdN,
    labels: labelsOverflow ? false : [...labelMap.values()],
    rep: repOut,
    ci: ciOverflow ? false : ci,
    waits: [...waitMap.values()],
    gaps: gapsOverflow ? false : gaps,
  };
  if (openWaits.length > 0) merged.openWaits = openWaits;
  return { merged, repOverlap };
}

function rebaseStreak(s: InsStreak | null, delta: number): InsStreak | null {
  if (!s) return null;
  return s[2] === 0 || delta === 0 ? [s[0], s[1], s[2], s[3], s[4]] : [s[0], s[1] + s[2] * delta, s[2], s[3], s[4]];
}

function combineStreak(a: InsStreak, b: InsStreak): InsStreak {
  const spans = a[4] && b[4] ? mergeFlatSpans(a[4], b[4]) : (a[4] ?? b[4]);
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3], spans];
}

function unpackInsThreadLabel(tl: InsThreadLabel, hasEdit: 0 | 1, delta: number) {
  const lid = tl[0];
  const flags = tl[1];
  const firstHasBash = (flags & 1) !== 0;
  const lastHasBash = (flags & 2) !== 0;
  if (tl.length === 3) {
    const s = rebaseStreak(tl[2], delta)!;
    return { lid, firstHasBash, lastHasBash, first: s, last: s, best: s };
  }
  void hasEdit;
  return {
    lid,
    firstHasBash,
    lastHasBash,
    first: rebaseStreak(tl[2], delta),
    last: rebaseStreak(tl[3], delta),
    best: rebaseStreak(tl[4], delta)!,
  };
}

/** Merge `InsCore` slices into one `InsCore` at `targetBaseMs`. Threads are folded in time order across hours and days. */
export function mergeInsCores(
  parts: readonly [baseMs: number, core: InsCore][],
  targetBaseMs: number,
): { merged: InsCore; threadOverlap: boolean } {
  let cmdN = 0;
  let threadOverlap = false;
  const labelMap = new Map<
    number,
    {
      n: number;
      totalMs: number;
      durs: number[];
      bashN: number;
      bashMs: number;
      bashNoEdit: number;
      open: number[];
    }
  >();

  type ThreadPiece = { baseMs: number; t: InsThread };
  const byThread = new Map<string, ThreadPiece[]>();

  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const [baseMs, core] = parts[pIdx]!;
    cmdN += core.cmdN;
    for (let i = 0; i < core.labels.length; i++) {
      const l = core.labels[i]!;
      const lid = l[0];
      let cur = labelMap.get(lid);
      if (!cur) {
        labelMap.set(lid, {
          n: l[1],
          totalMs: l[2],
          durs: [...l[3]],
          bashN: l[4],
          bashMs: l[5],
          bashNoEdit: l[6],
          open: l[7] ? [...l[7]] : [],
        });
      } else {
        cur.n += l[1];
        cur.totalMs += l[2];
        for (let j = 0; j < l[3].length; j++) cur.durs.push(l[3][j]!);
        cur.bashN += l[4];
        cur.bashMs += l[5];
        cur.bashNoEdit += l[6];
        if (l[7]) for (let j = 0; j < l[7].length; j++) cur.open.push(l[7][j]!);
      }
    }
    for (let i = 0; i < core.threads.length; i++) {
      const t = core.threads[i]!;
      let list = byThread.get(t[0]);
      if (!list) {
        list = [];
        byThread.set(t[0], list);
      }
      list.push({ baseMs, t });
    }
  }

  const threads: InsThread[] = [];
  for (const [threadId, pieces] of byThread) {
    if (pieces.length > 1) pieces.sort((a, b) => a.t[2] - b.t[2] || a.t[3] - b.t[3]);
    const p0 = pieces[0]!;
    const d0 = targetBaseMs - p0.baseMs;
    let accHasEdit: 0 | 1 = p0.t[1];
    let accFirstMs = p0.t[2];
    let accLastMs = p0.t[3];
    const accLabels = new Map<
      number,
      { firstHasBash: boolean; lastHasBash: boolean; first: InsStreak | null; last: InsStreak | null; best: InsStreak }
    >();
    for (let i = 0; i < p0.t[4].length; i++) {
      const u = unpackInsThreadLabel(p0.t[4][i]!, accHasEdit, d0);
      accLabels.set(u.lid, { firstHasBash: u.firstHasBash, lastHasBash: u.lastHasBash, first: u.first, last: u.last, best: u.best });
    }

    for (let pi = 1; pi < pieces.length; pi++) {
      const p = pieces[pi]!;
      const bHasEdit = p.t[1];
      const bFirstMs = p.t[2];
      const bLastMs = p.t[3];
      if (bFirstMs < accLastMs) threadOverlap = true;
      const dp = targetBaseMs - p.baseMs;
      const bMap = new Map<
        number,
        { firstHasBash: boolean; lastHasBash: boolean; first: InsStreak | null; last: InsStreak | null; best: InsStreak }
      >();
      for (let i = 0; i < p.t[4].length; i++) {
        const u = unpackInsThreadLabel(p.t[4][i]!, bHasEdit, dp);
        bMap.set(u.lid, { firstHasBash: u.firstHasBash, lastHasBash: u.lastHasBash, first: u.first, last: u.last, best: u.best });
      }
      const allLids = new Set<number>([...accLabels.keys(), ...bMap.keys()]);
      for (const lid of allLids) {
        const a = accLabels.get(lid);
        const b = bMap.get(lid);
        const aFirst = a?.first ?? null;
        const aLast = a?.last ?? null;
        const aBest = a?.best ?? null;
        const aFirstBash = a?.firstHasBash ?? false;
        const aLastBash = a?.lastHasBash ?? false;
        const bFirst = b?.first ?? null;
        const bLast = b?.last ?? null;
        const bBest = b?.best ?? null;
        const bFirstBash = b?.firstHasBash ?? false;
        const bLastBash = b?.lastHasBash ?? false;

        if (aLastBash && bFirstBash) {
          const le = labelMap.get(lid);
          if (le) le.bashNoEdit += 1;
        }
        const mid = aLast && bFirst ? combineStreak(aLast, bFirst) : null;
        let newFirst: InsStreak | null;
        let newFirstBash: boolean;
        if (accHasEdit) {
          newFirst = aFirst;
          newFirstBash = aFirstBash;
        } else {
          newFirst = aFirst && bFirst ? combineStreak(aFirst, bFirst) : (aFirst ?? bFirst);
          newFirstBash = aFirstBash || bFirstBash;
        }
        let newLast: InsStreak | null;
        let newLastBash: boolean;
        if (bHasEdit) {
          newLast = bLast;
          newLastBash = bLastBash;
        } else {
          newLast = aLast && bLast ? combineStreak(aLast, bLast) : (bLast ?? aLast);
          newLastBash = aLastBash || bLastBash;
        }
        let newBest = aBest;
        if (mid && (!newBest || mid[0] > newBest[0])) newBest = mid;
        if (bBest && (!newBest || bBest[0] > newBest[0])) newBest = bBest;
        if (newBest) {
          accLabels.set(lid, { firstHasBash: newFirstBash, lastHasBash: newLastBash, first: newFirst, last: newLast, best: newBest });
        }
      }
      accHasEdit = accHasEdit || bHasEdit ? 1 : 0;
      accFirstMs = Math.min(accFirstMs, bFirstMs);
      accLastMs = Math.max(accLastMs, bLastMs);
    }

    const tLabels: InsThreadLabel[] = [];
    for (const [lid, st] of accLabels) {
      const flags = (st.firstHasBash ? 1 : 0) | (st.lastHasBash ? 2 : 0);
      if (accHasEdit === 0) {
        tLabels.push([lid, flags, st.best]);
      } else {
        if (st.first === null && st.last === null && st.best[0] < REPEAT_MIN_RUNS) continue;
        const best: InsStreak =
          st.best[0] < REPEAT_MIN_RUNS && st.best !== st.first && st.best !== st.last
            ? [st.best[0], st.best[1], st.best[2], st.best[3], null]
            : st.best;
        tLabels.push([lid, flags, st.first, st.last, best]);
      }
    }
    threads.push([threadId, accHasEdit, accFirstMs, accLastMs, tLabels]);
  }

  const labels: InsLabel[] = [];
  for (const [lid, e] of labelMap) {
    const item: InsLabel = [lid, e.n, e.totalMs, e.durs, e.bashN, e.bashMs, e.bashNoEdit];
    if (e.open.length > 0) item.push(e.open);
    labels.push(item);
  }
  return { merged: { cmdN, labels, threads }, threadOverlap };
}

/** Merge `HourInsights` across hours of a single bot into one day `HourInsights`. */
export function mergeHourInsights(parts: readonly [baseMs: number, ins: HourInsights][], targetBaseMs: number): HourInsights {
  const all = mergeInsCores(parts, targetBaseMs).merged;
  const leadParts: [number, InsCore][] = [];
  let allLead = true;
  for (let i = 0; i < parts.length; i++) {
    const [baseMs, ins] = parts[i]!;
    if (ins.allLead) {
      leadParts.push([baseMs, ins]);
    } else if (ins.lead) {
      allLead = false;
      leadParts.push([baseMs, ins.lead]);
    } else if (ins.cmdN > 0) {
      allLead = false;
    }
  }
  if (leadParts.length === 0) return all;
  if (allLead) return { ...all, allLead: true };
  return { ...all, lead: mergeInsCores(leadParts, targetBaseMs).merged };
}

/** Extract the `InsCore` for `leadOnly` or all roles from a stored `HourInsights`. */
export function extractInsCore(ins: HourInsights, leadOnly: boolean): InsCore {
  if (!leadOnly) return ins;
  if (ins.allLead) return ins;
  if (ins.lead) return ins.lead;
  return { cmdN: 0, labels: [], threads: [] };
}

/** Candidate label IDs needed from `time_labels` for Breakdown `topCommands` + `repeated`. */
export function breakdownCandidateLabelIds(ex: HourExtras, until: number): number[] {
  const totals = new Map<number, { runs: number; ms: number }>();
  if (ex.labels !== false) {
    for (let i = 0; i < ex.labels.length; i++) {
      const l = ex.labels[i]!;
      let ms = l[3];
      if (l[8]) for (let j = 0; j < l[8].length; j++) ms += Math.max(until - l[8][j]!, 0);
      const t = totals.get(l[0]) ?? { runs: 0, ms: 0 };
      t.runs += l[2];
      t.ms += ms;
      totals.set(l[0], t);
    }
  }
  const topCutoff = [...totals.values()].map((t) => t.ms).sort((a, b) => b - a)[19] ?? 0;
  const ids = new Set<number>();
  for (const [id, t] of totals) if (t.runs >= REPEAT_MIN_RUNS || t.ms >= topCutoff) ids.add(id);
  if (ex.rep !== false) {
    for (let i = 0; i < ex.rep.length; i++) {
      const s = ex.rep[i]!;
      if (s[5] && s[5][2] >= 3) ids.add(s[5][0]);
      if (!s[7] && s[6] && s[6][2] >= 3) ids.add(s[6][0]);
      for (let j = 0; j < s[8].length; j++) if (s[8][j]![2] >= 3) ids.add(s[8][j]![0]);
    }
  }
  return [...ids];
}

/** Candidate label IDs needed from `time_labels` for Insights (one or two periods). */
export function insightsCandidateLabelIds(...periods: [InsCore, number][]): number[] {
  const cutoff = Math.min(SLOW_MIN_TOTAL, FULL_SUITE_MIN_TOTAL);
  const ids = new Set<number>();
  for (const [core, until] of periods) {
    for (let i = 0; i < core.labels.length; i++) {
      const l = core.labels[i]!;
      let ms = l[2];
      if (l[7]) for (let j = 0; j < l[7].length; j += 2) ms += Math.max(until - l[7][j]!, 0);
      if (l[1] >= REPEAT_MIN_RUNS || ms >= cutoff) ids.add(l[0]);
    }
    for (let i = 0; i < core.threads.length; i++) {
      const t = core.threads[i]!;
      for (let j = 0; j < t[4].length; j++) {
        const tl = t[4][j]!;
        const best = tl.length === 3 ? tl[2] : tl[4];
        if (best[0] >= REPEAT_MIN_RUNS) ids.add(tl[0]);
      }
    }
  }
  return [...ids];
}

/** A command's runs so far, by its label; the family is its oldest run's. */
export type CommandSum = { firstId: number; family: string; durs: number[]; total: number; max: number; failed: number };

export const TOP_COMMANDS = 20;

/** The commands that took longest in all, as the tool shows them. */
export function commandStats(by: ReadonlyMap<string, CommandSum>): CommandStat[] {
  return [...by.entries()]
    .sort((a, b) => b[1].total - a[1].total || cmpStr(a[0], b[0]))
    .slice(0, TOP_COMMANDS)
    .map(([label, e]) => ({
      label,
      family: headUtf16(e.family, 120),
      n: e.durs.length,
      totalMs: e.total,
      p50Ms: p50(e.durs),
      maxMs: e.max,
      failed: e.failed,
    }));
}

export function finalizeTopCommands(ex: HourExtras, labels: ReadonlyMap<number, LabelInfo>, until: number): CommandStat[] {
  if (ex.labels === false) return [];
  const by = new Map<string, CommandSum>();
  for (let i = 0; i < ex.labels.length; i++) {
    const l = ex.labels[i]!;
    const info = labels.get(l[0]);
    if (!info) continue;
    let e = by.get(info.text);
    if (!e) {
      e = { firstId: l[6], family: info.family, durs: [], total: 0, max: 0, failed: 0 };
      by.set(info.text, e);
    } else if (l[6] < e.firstId) {
      e.firstId = l[6];
      e.family = info.family;
    }
    e.total += l[3];
    if (l[4] > e.max) e.max = l[4];
    e.failed += l[5];
    for (let j = 0; j < l[7].length; j++) e.durs.push(l[7][j]!);
    if (l[8]) {
      for (let j = 0; j < l[8].length; j++) {
        const d = Math.max(until - l[8][j]!, 0);
        e.durs.push(d);
        e.total += d;
        if (d > e.max) e.max = d;
      }
    }
  }
  return commandStats(by);
}

export function finalizeRepeated(ex: HourExtras, labels: ReadonlyMap<number, LabelInfo>, baseMs: number, until: number, roleFilter?: string): RepeatStat[] {
  if (ex.rep === false) return [];
  const delta = until - baseMs;
  const matched = ex.rep
    .filter((s) => (roleFilter === undefined ? s[2] !== 2 : s[2] !== 1 && s[1] === roleFilter))
    .sort((a, b) => cmpStr(a[0], b[0]));
  const out: RepeatStat[] = [];
  for (let i = 0; i < matched.length; i++) {
    const s = matched[i]!;
    const threadId = s[0];
    const emit = (r: RepRun | null) => {
      if (!r || r[2] < 3) return;
      const label = labels.get(r[0])?.text ?? "";
      const totalMs = r[3] + r[4] * delta;
      out.push({ label, threadId, ...(r[1] === null ? {} : { taskId: r[1] }), n: r[2], totalMs });
    };
    if (s[7]) {
      emit(s[5]);
    } else {
      emit(s[5]);
      for (let j = 0; j < s[8].length; j++) emit(s[8][j]!);
      emit(s[6]);
    }
  }
  return out.sort((a, b) => b.totalMs - a.totalMs).slice(0, 10);
}

export function finalizeHumanWait(ex: HourExtras, until: number): HumanWait {
  let totalMs = 0;
  let n = 0;
  let longest: { spanId: number; ms: number; label: string | null } | undefined;
  for (let i = 0; i < ex.waits.length; i++) {
    const w = ex.waits[i]!;
    n += w[1];
    totalMs += w[2];
    if (!longest || w[4] > longest.ms || (w[4] === longest.ms && w[3] < longest.spanId)) {
      longest = { spanId: w[3], ms: w[4], label: w[5] };
    }
  }
  if (ex.openWaits) {
    for (let i = 0; i < ex.openWaits.length; i++) {
      const ow = ex.openWaits[i]!;
      const d = Math.max(until - ow[1], 0);
      n += 1;
      totalMs += d;
      if (!longest || d > longest.ms || (d === longest.ms && ow[0] < longest.spanId)) {
        longest = { spanId: ow[0], ms: d, label: ow[2] };
      }
    }
  }
  return {
    totalMs,
    n,
    ...(longest ? { longest: { spanId: longest.spanId, ms: longest.ms, ...(longest.label === null ? {} : { label: longest.label }) } } : {}),
  };
}

export function finalizeInsightCandidates(core: InsCore, labels: ReadonlyMap<number, LabelInfo>, baseMs: number, until: number): InsightCandidate[] {
  const delta = until - baseMs;
  const slowBy = new Map<string, { durs: number[]; total: number; labelIds: number[] }>();
  const fullBy = new Map<string, { n: number; total: number; noEdit: number; labelIds: number[] }>();

  for (let i = 0; i < core.labels.length; i++) {
    const l = core.labels[i]!;
    const info = labels.get(l[0]);
    if (!info) continue;
    const lab = info.text;
    let total = l[2];
    const durs = [...l[3]];
    let bashTotal = l[5];
    if (l[7]) {
      for (let j = 0; j < l[7].length; j += 2) {
        const st = l[7][j]!;
        const k = l[7][j + 1]!;
        const d = Math.max(until - st, 0);
        durs.push(d);
        total += d;
        if (k === 10) bashTotal += d;
      }
    }
    let sl = slowBy.get(lab);
    if (!sl) {
      slowBy.set(lab, { durs, total, labelIds: [l[0]] });
    } else {
      for (let j = 0; j < durs.length; j++) sl.durs.push(durs[j]!);
      sl.total += total;
      sl.labelIds.push(l[0]);
    }
    if (l[4] > 0 && info.isFullSuite) {
      let fl = fullBy.get(lab);
      if (!fl) {
        fullBy.set(lab, { n: l[4], total: bashTotal, noEdit: l[6], labelIds: [l[0]] });
      } else {
        fl.n += l[4];
        fl.total += bashTotal;
        fl.noEdit += l[6];
        fl.labelIds.push(l[0]);
      }
    }
  }

  const out: InsightCandidate[] = [];
  for (const [lab, fl] of fullBy) {
    out.push({
      rule: "full_suite_repeat",
      key: lab,
      fired: fl.n >= FULL_SUITE_MIN_RUNS && fl.total >= FULL_SUITE_MIN_TOTAL,
      label: lab,
      labelIds: fl.labelIds,
      numbers: [
        ["runs", fl.n],
        ["total_ms", fl.total],
        ["no_edit", fl.noEdit],
      ],
      spans: [],
      weight: fl.total,
    });
  }

  for (let i = 0; i < core.threads.length; i++) {
    const t = core.threads[i]!;
    const threadId = t[0];
    for (let j = 0; j < t[4].length; j++) {
      const tl = t[4][j]!;
      const info = labels.get(tl[0]);
      if (!info) continue;
      const best = tl.length === 3 ? tl[2] : tl[4];
      if (best[0] === 0) continue;
      const sum = best[1] + best[2] * delta;
      out.push({
        rule: "repeat_no_change",
        key: `${threadId}|${info.text}`,
        fired: best[0] >= REPEAT_MIN_RUNS,
        label: info.text,
        threadId,
        ...(best[3] !== null ? { taskId: best[3] } : {}),
        numbers: [
          ["runs", best[0]],
          ["total_ms", sum],
        ],
        spans: unflattenSpans(best[4]),
        weight: sum,
      });
    }
  }

  const slowSorted = [...slowBy.entries()].sort((a, b) => b[1].total - a[1].total || cmpStr(a[0], b[0]));
  for (let i = 0; i < slowSorted.length; i++) {
    const [lab, sl] = slowSorted[i]!;
    const fired = i < SLOW_TOP && sl.total >= SLOW_MIN_TOTAL;
    const med = p50(sl.durs);
    out.push({
      rule: "slow_commands",
      key: lab,
      fired,
      label: lab,
      labelIds: sl.labelIds,
      numbers: [
        ["runs", sl.durs.length],
        ["total_ms", sl.total],
        ["p50_ms", med],
      ],
      spans: [],
      weight: sl.total,
    });
  }

  return out;
}
