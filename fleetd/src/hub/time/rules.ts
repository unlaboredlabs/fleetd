// The insight rules: deterministic aggregates over a period's spans, never a
// model. Thresholds are the constants below, and every finding carries the numbers it was built from.
import type { FiredIn, Insight, InsightNumber, InsightRule } from "../../shared/contracts.ts";
import { dur, type Row, type RuleInput } from "./model.ts";

const MIN = 60_000;
const SEC = 1_000;
export const FULL_SUITE_MIN_RUNS = 5;
export const FULL_SUITE_MIN_TOTAL = 10 * MIN;
export const REPEAT_MIN_RUNS = 3;
export const SLOW_MIN_TOTAL = 2 * MIN;
export const SLOW_TOP = 10;
/** The most findings returned, and the most span ids one finding carries. */
export const MAX_INSIGHTS = 30;
export const MAX_SPAN_IDS = 200;

/** The program families the `full_suite_repeat` rule treats as test runners. */
const TEST_FAMILIES = ["cargo test", "cargo nextest", "npm test", "pnpm test", "yarn test", "vp test", "pytest", "go test", "jest", "vitest"];

/** One rule's result for one key, fired or not: the numbers are kept either way so a comparison can show them. */
type Candidate = {
  rule: InsightRule;
  key: string;
  fired: boolean;
  buildMessage: () => string;
  numbers: [string, number][];
  rows: Row[];
  /** The total time the finding names; findings rank by it. */
  weight: number;
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const pad = (n: number) => String(n).padStart(2, "0");

/** "34s", "2m10s", "51m", "1h12m". */
export function fmtDur(ms: number): string {
  const s = Math.floor(Math.max(ms, 0) / SEC);
  const [h, m, sec] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  if (h > 0) return m === 0 ? `${h}h` : `${h}h${pad(m)}m`;
  if (m >= 10 || (m > 0 && sec === 0)) return `${m}m`;
  if (m > 0) return `${m}m${pad(sec)}s`;
  return `${sec}s`;
}

/** Nearest-rank percentile; 0 for no values. */
function pct(values: Float64Array, p: number): number {
  const len = values.length;
  if (len === 0) return 0;
  values.sort();
  const idx = Math.max(Math.ceil((len * p) / 100), 1) - 1;
  return values[Math.min(idx, len - 1)] as number;
}

function short(label: string): string {
  if (label.length <= 150) return label;
  let out = "";
  for (const ch of label) {
    if (out.length + ch.length > 150) return `${out}…`;
    out += ch;
  }
  return out;
}

const label = (row: Row) => row.label ?? "";

function spansOf(rows: Row[], limit?: number): [number, number][] {
  const n = rows.length;
  if (n === 0) return [];
  let sorted = true;
  for (let i = 1; i < n; i++) {
    const prev = rows[i - 1] as Row;
    const cur = rows[i] as Row;
    if (cur.startMs < prev.startMs || (cur.startMs === prev.startMs && cur.id < prev.id)) {
      sorted = false;
      break;
    }
  }
  if (sorted) {
    const out: [number, number][] = [];
    let lastS = -Infinity;
    let lastId = -Infinity;
    for (let i = 0; i < n; i++) {
      const r = rows[i] as Row;
      if (r.startMs === lastS && r.id === lastId) continue;
      lastS = r.startMs;
      lastId = r.id;
      out.push([lastS, lastId]);
      if (limit !== undefined && out.length >= limit) break;
    }
    return out;
  }
  const all = rows.map((r): [number, number] => [r.startMs, r.id]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (let i = 0; i < all.length; i++) {
    const x = all[i] as [number, number];
    if (i > 0 && x[0] === (all[i - 1] as [number, number])[0] && x[1] === (all[i - 1] as [number, number])[1]) continue;
    out.push(x);
    if (limit !== undefined && out.length >= limit) break;
  }
  return out;
}

function total(rows: Row[]): number {
  let n = 0;
  for (let i = 0; i < rows.length; i++) n += dur(rows[i] as Row);
  return n;
}

function taskName(input: RuleInput, row: Row): string {
  if (row.taskId !== undefined) {
    const title = input.taskTitles.get(row.taskId);
    return title === undefined ? row.taskId : `${row.taskId} ${title}`;
  }
  return row.threadId !== undefined ? `thread ${row.threadId}` : "a session";
}

const isCommand = (row: Row) => (row.kind === "tool.bash" || row.kind === "git") && row.label !== undefined;

function familyOf(fam: string, lab: string): string | undefined {
  for (let i = 0; i < TEST_FAMILIES.length; i++) {
    const f = TEST_FAMILIES[i] as string;
    if (fam === f || lab === f || lab.startsWith(`${f} `)) return f;
  }
  return undefined;
}

/** The label runs the whole suite: after the family (and a `run` subcommand) nothing but flags until a shell operator. */
function isFullSuite(lab: string, family: string): boolean {
  const pos = lab.indexOf(family);
  if (pos < 0) return true;
  const rest = lab
    .slice(pos + family.length)
    .split(/\s+/)
    .filter(Boolean);
  if (rest[0] === "run") rest.shift();
  let afterDashes = false;
  for (const tok of rest) {
    if (tok === "|" || tok === "||" || tok === "&&" || tok === ";" || tok.includes(">") || tok.includes("<")) break;
    if (tok === "--") {
      afterDashes = true;
      continue;
    }
    if (afterDashes || !tok.startsWith("-")) return false;
  }
  return true;
}

type Prepared = {
  editsByThread: Map<string, number[]>;
  cmdByLabel: Map<string, { rows: Row[]; totalMs: number }>;
  cmdByThread: Map<string, Row[]>;
};

function prepare(input: RuleInput): Prepared {
  const editsByThread = new Map<string, number[]>();
  if (input.editsByThread) {
    for (const [thread, list] of input.editsByThread) {
      let sorted = true;
      for (let i = 1; i < list.length; i++) {
        if ((list[i] as number) < (list[i - 1] as number)) {
          sorted = false;
          break;
        }
      }
      editsByThread.set(thread, sorted ? list : list.slice().sort((a, b) => a - b));
    }
  }
  const cmdByLabel = new Map<string, { rows: Row[]; totalMs: number }>();
  const cmdByThread = new Map<string, Row[]>();
  let addedEdits = false;
  for (let i = 0; i < input.rows.length; i++) {
    const r = input.rows[i] as Row;
    if (r.kind === "tool.edit") {
      if (r.threadId !== undefined) {
        let list = editsByThread.get(r.threadId);
        if (!list) editsByThread.set(r.threadId, (list = []));
        else if (input.editsByThread && list === input.editsByThread.get(r.threadId)) {
          list = list.slice();
          editsByThread.set(r.threadId, list);
        }
        list.push(r.startMs);
        addedEdits = true;
      }
      continue;
    }
    if (!isCommand(r)) continue;
    const lab = r.label as string;
    let entry = cmdByLabel.get(lab);
    if (!entry) cmdByLabel.set(lab, (entry = { rows: [], totalMs: 0 }));
    entry.rows.push(r);
    entry.totalMs += dur(r);
    if (r.threadId !== undefined) {
      let tlist = cmdByThread.get(r.threadId);
      if (!tlist) cmdByThread.set(r.threadId, (tlist = []));
      tlist.push(r);
    }
  }
  if (addedEdits) {
    for (const e of editsByThread.values()) if (e.length > 1) e.sort((a, b) => a - b);
  }
  return { editsByThread, cmdByLabel, cmdByThread };
}

type ExtraKeys = {
  fullSuite: Set<string>;
  slow: Set<string>;
  repeatByThread: Map<string, Set<string>>;
};

function evalFullSuiteLabel(
  prep: Prepared,
  lab: string,
  entry: { rows: Row[]; totalMs: number },
  firedOnly: boolean,
  suiteCache: Map<string, boolean>,
  out: Candidate[],
): void {
  if (firedOnly && entry.rows.length < FULL_SUITE_MIN_RUNS) return;
  let runs: Row[] | undefined;
  let sum = 0;
  for (let i = 0; i < entry.rows.length; i++) {
    const r = entry.rows[i] as Row;
    if (r.kind !== "tool.bash") continue;
    const fam = r.family ?? "";
    const cacheKey = `${fam}\0${lab}`;
    let ok = suiteCache.get(cacheKey);
    if (ok === undefined) {
      const f = familyOf(fam, lab);
      ok = f !== undefined && isFullSuite(lab, f);
      suiteCache.set(cacheKey, ok);
    }
    if (!ok) continue;
    if (!runs) runs = [];
    runs.push(r);
    sum += dur(r);
  }
  if (!runs || runs.length === 0) return;
  const n = runs.length;
  const fired = n >= FULL_SUITE_MIN_RUNS && sum >= FULL_SUITE_MIN_TOTAL;
  if (firedOnly && !fired) return;
  let k = 0;
  const byT = new Map<string, Row[]>();
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i] as Row;
    if (r.threadId === undefined) continue;
    let list = byT.get(r.threadId);
    if (!list) byT.set(r.threadId, (list = []));
    list.push(r);
  }
  for (const [thread, threadRuns] of byT) {
    if (threadRuns.length < 2) continue;
    threadRuns.sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    const editMs = prep.editsByThread.get(thread);
    if (!editMs || editMs.length === 0) {
      k += threadRuns.length - 1;
      continue;
    }
    let ei = 0;
    const elen = editMs.length;
    for (let i = 1; i < threadRuns.length; i++) {
      const from = (threadRuns[i - 1] as Row).startMs;
      const to = (threadRuns[i] as Row).startMs;
      while (ei < elen && (editMs[ei] as number) < from) ei++;
      if (ei >= elen || (editMs[ei] as number) >= to) k += 1;
    }
  }
  out.push({
    rule: "full_suite_repeat",
    key: lab,
    fired,
    buildMessage: () => `agents ran the full test suite \`${short(lab)}\` ${n}× (${fmtDur(sum)}); ${k} runs followed no edit since the previous run`,
    numbers: [
      ["runs", n],
      ["total_ms", sum],
      ["no_edit", k],
    ],
    rows: runs,
    weight: sum,
  });
}

function fullSuiteRepeat(prep: Prepared, firedOnly: boolean, out: Candidate[]): void {
  const suiteCache = new Map<string, boolean>();
  for (const [lab, entry] of prep.cmdByLabel) evalFullSuiteLabel(prep, lab, entry, firedOnly, suiteCache, out);
}

function emitRepeatStreak(
  input: RuleInput,
  lab: string,
  runs: Row[],
  editMs: number[] | undefined,
  elen: number,
  firedOnly: boolean,
  out: Candidate[],
): void {
  if (firedOnly && runs.length < REPEAT_MIN_RUNS) return;
  let best: Row[];
  if (elen === 0) {
    best = runs;
  } else {
    best = [];
    let cur: Row[] = [];
    let ei = 0;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i] as Row;
      const prev = cur[cur.length - 1];
      if (prev) {
        while (ei < elen && (editMs![ei] as number) < prev.startMs) ei++;
        if (ei < elen && (editMs![ei] as number) < r.startMs) cur = [];
      }
      cur.push(r);
      if (cur.length > best.length) best = cur;
    }
  }
  if (best.length === 0) return;
  const fired = best.length >= REPEAT_MIN_RUNS;
  if (firedOnly && !fired) return;
  const first = best[0] as Row;
  const sum = total(best);
  out.push({
    rule: "repeat_no_change",
    key: `${first.threadId ?? ""}|${lab}`,
    fired,
    buildMessage: () => `\`${short(lab)}\` ran ${best.length}× in a row in ${taskName(input, first)} with nothing changed between runs (${fmtDur(sum)})`,
    numbers: [
      ["runs", best.length],
      ["total_ms", sum],
    ],
    rows: best,
    weight: sum,
  });
}

function repeatNoChange(input: RuleInput, prep: Prepared, firedOnly: boolean, out: Candidate[]): void {
  for (const [thread, rows] of prep.cmdByThread) {
    const n = rows.length;
    if (firedOnly && n < REPEAT_MIN_RUNS) continue;
    let sorted = true;
    const firstLab = (rows[0] as Row).label as string;
    let sameLab = true;
    for (let i = 1; i < n; i++) {
      const prev = rows[i - 1] as Row;
      const cur = rows[i] as Row;
      if (cur.startMs < prev.startMs || (cur.startMs === prev.startMs && cur.id < prev.id)) sorted = false;
      if (cur.label !== firstLab) sameLab = false;
    }
    if (!sorted) rows.sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    const editMs = prep.editsByThread.get(thread);
    const elen = editMs ? editMs.length : 0;
    if (sameLab) {
      emitRepeatStreak(input, firstLab, rows, editMs, elen, firedOnly, out);
      continue;
    }
    const byLab = new Map<string, Row[]>();
    for (let i = 0; i < n; i++) {
      const r = rows[i] as Row;
      const lab = r.label as string;
      let list = byLab.get(lab);
      if (!list) byLab.set(lab, (list = []));
      list.push(r);
    }
    for (const [lab, runs] of byLab) emitRepeatStreak(input, lab, runs, editMs, elen, firedOnly, out);
  }
}

function makeSlowCandidate(lab: string, sum: number, rows: Row[], fired: boolean): Candidate {
  const durs = new Float64Array(rows.length);
  for (let j = 0; j < rows.length; j++) durs[j] = dur(rows[j] as Row);
  const p50 = pct(durs, 50);
  return {
    rule: "slow_commands",
    key: lab,
    fired,
    buildMessage: () => `\`${short(lab)}\`: ${rows.length}×, ${fmtDur(sum)}, median ${fmtDur(p50)}`,
    numbers: [
      ["runs", rows.length],
      ["total_ms", sum],
      ["p50_ms", p50],
    ],
    rows,
    weight: sum,
  };
}

function slowCommands(prep: Prepared, firedOnly: boolean, out: Candidate[]): void {
  const all: [number, string, Row[]][] = [];
  for (const [lab, entry] of prep.cmdByLabel) all.push([entry.totalMs, lab, entry.rows]);
  all.sort((a, b) => b[0] - a[0] || cmp(a[1], b[1]));
  for (let i = 0; i < all.length; i++) {
    const [sum, lab, rows] = all[i] as [number, string, Row[]];
    const fired = i < SLOW_TOP && sum >= SLOW_MIN_TOTAL;
    if (firedOnly && !fired) break;
    out.push(makeSlowCandidate(lab, sum, rows, fired));
  }
}

function extraCandidates(input: RuleInput, prep: Prepared, extra: ExtraKeys): Candidate[] {
  const out: Candidate[] = [];
  if (extra.fullSuite.size > 0) {
    const suiteCache = new Map<string, boolean>();
    for (const lab of extra.fullSuite) {
      const entry = prep.cmdByLabel.get(lab);
      if (entry) evalFullSuiteLabel(prep, lab, entry, false, suiteCache, out);
    }
  }
  for (const lab of extra.slow) {
    const entry = prep.cmdByLabel.get(lab);
    if (entry) out.push(makeSlowCandidate(lab, entry.totalMs, entry.rows, false));
  }
  for (const [thread, labs] of extra.repeatByThread) {
    const rows = prep.cmdByThread.get(thread);
    if (!rows || rows.length === 0) continue;
    let sorted = true;
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1] as Row;
      const cur = rows[i] as Row;
      if (cur.startMs < prev.startMs || (cur.startMs === prev.startMs && cur.id < prev.id)) {
        sorted = false;
        break;
      }
    }
    if (!sorted) rows.sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    const editMs = prep.editsByThread.get(thread);
    const elen = editMs ? editMs.length : 0;
    for (const lab of labs) {
      const runs = rows.filter((r) => r.label === lab);
      if (runs.length > 0) emitRepeatStreak(input, lab, runs, editMs, elen, false, out);
    }
  }
  return out;
}

function candidatesFrom(input: RuleInput, prep: Prepared, firedOnly: boolean, onlyRule?: InsightRule): Candidate[] {
  const out: Candidate[] = [];
  if (!onlyRule || onlyRule === "full_suite_repeat") fullSuiteRepeat(prep, firedOnly, out);
  if (!onlyRule || onlyRule === "repeat_no_change") repeatNoChange(input, prep, firedOnly, out);
  if (!onlyRule || onlyRule === "slow_commands") slowCommands(prep, firedOnly, out);
  return out;
}

function candidates(input: RuleInput, firedOnly: boolean, onlyRule?: InsightRule): Candidate[] {
  return candidatesFrom(input, prepare(input), firedOnly, onlyRule);
}

const numbers = (n: [string, number][]): InsightNumber[] => n.slice(0, 12).map(([name, value]) => ({ name, value }));
const zeros = (n: [string, number][]): [string, number][] => n.map(([k]) => [k, 0]);

function message(m: string): string {
  let s = m;
  while (s.length > 600) s = s.slice(0, -1);
  return s || "-";
}

const toInsight = (c: Candidate): Insight => ({
  rule: c.rule,
  message: message(c.buildMessage()),
  numbers: numbers(c.numbers),
  spanIds: spansOf(c.rows, MAX_SPAN_IDS).map(([, id]) => id),
});

/** Strongest first: the time a finding names, then rule name and key. */
const byStrength = (a: Candidate, b: Candidate, wa: number, wb: number) => wb - wa || cmp(a.rule, b.rule) || cmp(a.key, b.key);

/** Every rule that fires on `input`, strongest first, at most MAX_INSIGHTS. */
export function insights(input: RuleInput): Insight[] {
  return candidates(input, true)
    .sort((a, b) => byStrength(a, b, a.weight, b.weight))
    .slice(0, MAX_INSIGHTS)
    .map(toInsight);
}

/** `insights` for the current period, with each finding's numbers for the compare period beside it. */
export function compare(current: RuleInput, previous: RuleInput): Insight[] {
  const key = (c: Candidate) => `${c.rule}\u0000${c.key}`;
  const prepCur = prepare(current);
  const prepPrev = prepare(previous);
  // First pass: only candidates that actually fire in each period.
  const cur = new Map(candidatesFrom(current, prepCur, true).map((c) => [key(c), c]));
  const prev = new Map(candidatesFrom(previous, prepPrev, true).map((c) => [key(c), c]));
  const addExtra = (target: ExtraKeys, c: Candidate) => {
    if (c.rule === "full_suite_repeat") target.fullSuite.add(c.key);
    else if (c.rule === "slow_commands") target.slow.add(c.key);
    else if (c.rule === "repeat_no_change") {
      const first = c.rows[0];
      const thread = first?.threadId ?? "";
      const lab = first?.label ?? "";
      let set = target.repeatByThread.get(thread);
      if (!set) target.repeatByThread.set(thread, (set = new Set()));
      set.add(lab);
    }
  };
  const needCur: ExtraKeys = { fullSuite: new Set(), slow: new Set(), repeatByThread: new Map() };
  const needPrev: ExtraKeys = { fullSuite: new Set(), slow: new Set(), repeatByThread: new Map() };
  for (const [k, c] of prev) if (!cur.has(k)) addExtra(needCur, c);
  for (const [k, c] of cur) if (!prev.has(k)) addExtra(needPrev, c);
  // Second pass: fill non-fired counterparts only for keys that fired in the other period.
  if (needCur.fullSuite.size > 0 || needCur.slow.size > 0 || needCur.repeatByThread.size > 0) {
    for (const c of extraCandidates(current, prepCur, needCur)) {
      const k = key(c);
      if (!cur.has(k)) cur.set(k, c);
    }
  }
  if (needPrev.fullSuite.size > 0 || needPrev.slow.size > 0 || needPrev.repeatByThread.size > 0) {
    for (const c of extraCandidates(previous, prepPrev, needPrev)) {
      const k = key(c);
      if (!prev.has(k)) prev.set(k, c);
    }
  }
  const keys = [...new Set([...[...cur.entries(), ...prev.entries()].filter(([, c]) => c.fired).map(([k]) => k)])].sort(cmp);
  const found = keys.map((k): [number, Candidate, Candidate | undefined, FiredIn] => {
    const c = cur.get(k);
    const p = prev.get(k);
    const fired: FiredIn = c?.fired && p?.fired ? "both" : c?.fired ? "current" : "compare";
    const shown = (fired === "compare" ? p : c) as Candidate;
    const main: Candidate = { ...shown, numbers: c ? c.numbers : zeros(shown.numbers) };
    return [Math.max(c?.weight ?? 0, p?.weight ?? 0), main, p, fired];
  });
  found.sort((a, b) => byStrength(a[1], b[1], a[0], b[0]));
  return found.slice(0, MAX_INSIGHTS).map(([, main, p, fired]) => ({
    ...toInsight(main),
    compare: numbers(p ? p.numbers : zeros(main.numbers)),
    firedIn: fired,
  }));
}

/** The span ids a rule links to on `input`, all of them, oldest first. */
export function ruleSpans(input: RuleInput, rule: InsightRule): number[] {
  const all = candidates(input, true, rule)
    .flatMap((c) => spansOf(c.rows))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return all.filter((x, i) => i === 0 || x[0] !== (all[i - 1] as [number, number])[0] || x[1] !== (all[i - 1] as [number, number])[1]).map(([, id]) => id);
}
