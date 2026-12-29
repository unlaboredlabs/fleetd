import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhOut } from "../src/hub/train/gh.ts";
import { type History, type Known, lastSeen, otherCi, remember, seenText } from "../src/hub/train/other_ci.ts";
import { httpError, Kit, REPO } from "./train_kit.ts";
import { setup, check, deployOnly, duringCi, kit, merges } from "./train_no_checks_kit.ts";

setup();

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
/** Pushes PR `n`'s branch `ago` minutes before now: the head it gets. */
function pushOf(k: Kit, n: number, ago: number, extra: Parameters<Kit["pr"]>[3] = {}): string {
  k.pr(n, `fleetd/T${n}-x`, { [`${n}.md`]: `${ago}\n` }, extra);
  const sha = k.gh.headOf(`fleetd/T${n}-x`)!;
  k.gh.pushedAt.set(sha, k.clock.ms - ago * MINUTE);
  return sha;
}
/** Has `count` pushes to a branch with no PR, all `ago` minutes before now, `gone` of them the branch's removal. */
function burstOf(k: Kit, count: number, ago: number, gone = 0): void {
  pushOf(k, 8, ago);
  k.gh.pulls.delete(8);
  const [none, shas] = ["0".repeat(40), Array.from({ length: count }, (_, i) => `${i + 1}`.padStart(40, "a"))];
  writeFileSync(join(k.origin, "logs/refs/heads/fleetd/T8-x"), shas.map((sha, i) => `${i < gone ? `${sha} ${none}` : `${none} ${sha}`} x <x@example.invalid> 0 +0000\tpush\n`).join(""));
  for (const sha of [none, ...shas]) k.gh.pushedAt.set(sha, k.clock.ms - ago * MINUTE);
}
/**
 * A repo with no workflow, where Vercel last reported two hours ago on main's newest commit. PR 5 was pushed `silent`
 * minutes ago, with no report, and PR 6 just now. `late`: when Vercel reports on PR 6's head after all.
 */
function vercel(silent?: number, late?: number): Kit {
  const k = deployOnly();
  k.gh.noCi = true;
  const [now, last] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(last, now - 2 * HOUR);
  if (silent !== undefined) pushOf(k, 5, silent);
  const head = pushOf(k, 6, 0);
  k.gh.provider = (sha) => (sha === last ? [["Vercel", "success", now - 2 * HOUR + MINUTE]] : sha === head && late !== undefined && k.clock.ms >= now + late ? [["Vercel", "success", now + late]] : []);
  return k;
}
const run6 = async (k: Kit) => {
  await k.enqueue(6);
  await k.settle();
  return merges(k);
};
const notes = (k: Kit) => k.host.sends.map(([, text]) => text).join("\n");

test("a provider silent on two PRs since its last report is gone: the PR merges on its review alone, and says which provider and where it last reported", async () => {
  const k = vercel(60);
  const [start, last] = [k.clock.ms, k.gh.headOf("main")!];
  expect(await run6(k)).toEqual(["merge #6"]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(15 * MINUTE);
  const said = `no longer waits for Vercel (ci.example.invalid), last seen on ${last.slice(0, 12)}`;
  expect(k.host.told.filter((t) => t.includes(`merged on its review alone: no CI runs on it. The train ${said}.`))).toHaveLength(1);
  expect(k.gh.calls.flat().filter((a) => a.includes(`reviewed; ${said}`))).toHaveLength(1);
});

for (const late of ["failure", "failed read"]) test(`a ${late} on the head while the other commits are read for the last time keeps a PR whose provider was gone from merging on its review alone`, async () => {
  const k = vercel(60);
  const [start, before, head, other] = [k.clock.ms, k.gh.provider!, k.gh.headOf("fleetd/T6-x")!, k.gh.headOf("fleetd/T5-x")!];
  // PR 5's silent head is read afresh for the merge, once PR 6's has had its 15 minutes.
  let read = false;
  k.gh.provider = (sha) => {
    read ||= sha === other && k.clock.ms >= start + 15 * MINUTE;
    if (sha !== head || !read) return before(sha);
    if (late === "failure") return [["Vercel", "failure", k.clock.ms]];
    throw new Error("GitHub gave no answer");
  };
  expect(await run6(k)).toEqual([]);
  expect(read).toBe(true);
  expect(k.gh.calls.flat().filter((a) => a.includes("reviewed;"))).toEqual([]);
});

for (const back of [true, false]) test(`GitHub refuses a PR whose provider was gone until its check reports: ${back ? "it reports, so the PR merges as one with CI, on the base that moved meanwhile" : "it stays silent, and the PR merges on its review alone, said once"}`, async () => {
  const k = vercel(60);
  k.gh.upToDate = false;
  const [before, head, main] = [k.gh.provider!, k.gh.headOf("fleetd/T6-x")!, k.gh.headOf("main")!];
  k.gh.mergeReplies = [httpError(405, 'Required status check "Vercel" is expected.')];
  const refused = () => k.gh.log.includes("refused #6");
  if (back) {
    Object.defineProperty(k.gh, "required", { get: () => (refused() ? ["Vercel"] : []) });
    k.gh.provider = (sha) => {
      if (!refused() || sha === main) return before(sha);
      if (k.gh.headOf("main") === main) k.commitMain({ "other.md": "y" });
      return [["Vercel", "success", k.clock.ms]];
    };
  }
  expect(await run6(k)).toEqual(["merge #6"]);
  expect(refused()).toBe(true);
  // Tested again on the base as it stands, not merged on the head Vercel passed before it moved.
  expect(k.gh.headOf("fleetd/T6-x") === head).toBe(!back);
  const said = k.gh.calls.flat().filter((a) => a.includes("rebased onto main, "));
  expect(said.map((a) => a.includes("reviewed; no longer waits for Vercel"))).toEqual(back ? [true, false, false] : [true]);
  expect(k.host.told.filter((t) => t.includes("merged on its review alone"))).toHaveLength(back ? 0 : 1);
});

test("a PR whose provider turns out gone while a batch is in CI behind it merges on that look, not after the batch's CI", async () => {
  const k = vercel(60);
  k.train.options.pipelineDepth = 2;
  await k.enqueue(6);
  const took = await duringCi(k, 6, () => {
    const seven = pushOf(k, 7, 0);
    k.gh.runs = (sha) => (sha === seven ? [check()] : []);
    k.train.records.create({ ...k.change(6), prNumber: 7, prUrl: `https://github.com/${REPO}/pull/7`, headSha: seven, state: "ready" });
  });
  expect([...k.gh.pulls.values()].some((p) => p.branch.includes("train/"))).toBe(true);
  expect(merges(k)).toEqual(["merge #6"]);
  expect(took).toBeLessThan(20 * MINUTE);
  expect(k.gh.calls.flat().filter((a) => a.includes("rebased onto main, reviewed; no longer waits for Vercel"))).toHaveLength(1);
});

for (const silent of [undefined, 60]) test(`a provider that is only late is waited for: silent on ${silent ? "another PR's head" : "no other head"}, and on the PR's for ten minutes`, async () => {
  const k = vercel(silent, 10 * MINUTE);
  const start = k.clock.ms;
  expect(await run6(k)).toEqual(["merge #6"]);
  expect(k.clock.ms - start).toBeGreaterThanOrEqual(10 * MINUTE);
  expect(k.host.told).toEqual([]);
});

test("a provider silent on the PR's head alone is waited for; the note names it, where it last reported and what settles it", async () => {
  const k = vercel();
  expect(await run6(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${k.gh.headOf("main")!.slice(0, 12)}. If its provider is gone, one more push to a pull request that is ready and not a fork's settles it: once that one is silent for 15 minutes too, the train stops waiting for it.`);
});

test("main's silent pushes say nothing of what runs on PRs", async () => {
  const k = vercel();
  for (const ago of [90, 60, 30]) {
    k.commitMain({ [`${ago}.md`]: "x\n" });
    k.gh.pushedAt.set(k.gh.headOf("main")!, k.clock.ms - ago * MINUTE);
  }
  expect(await run6(k)).toEqual([]);
});

test("a hub that just started knows a provider that reports on PRs alone by their newest heads", async () => {
  const k = vercel();
  const [other, at] = [pushOf(k, 7, 30), k.clock.ms - 25 * MINUTE];
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : []);
  expect(await k.train.withoutCi(await k.enqueue(6), "main", true)).toBe(false);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
});

test("a report the train has read stays read once its push has left the list, and the note names its commit", async () => {
  const k = vercel(60);
  const [other, before, at] = [pushOf(k, 7, 55), k.gh.provider!, k.clock.ms - 50 * MINUTE];
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : before(sha));
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  burstOf(k, 100, 1);
  expect((await k.train.github.pushes(REPO)).pushes.map((p) => p.sha)).not.toContain(other);
  await k.settle();
  expect(merges(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
});

test("a hundred removed branches hide every push: a PR on its first silent head waits, by a report the train read before and with none known", async () => {
  const k = vercel();
  const other = pushOf(k, 7, 60);
  const at = k.clock.ms - 55 * MINUTE;
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : []);
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  k.gh.pulls.delete(7);
  k.clock.ms += 20 * MINUTE;
  burstOf(k, 100, 1, 100);
  expect(await k.train.github.pushes(REPO)).toEqual({ pushes: [], more: true });
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  k.train.github.reported.clear();
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  // Pushes are told again, at the next read.
  k.clock.ms += 11 * MINUTE;
  burstOf(k, 100, 1, 99);
  expect(await k.train.withoutCi(change, "main", true)).toBe(true);
});

/** GitHub's reads that show whether CI is still to come, by what is asked for. */
const READS: [string, RegExp][] = [
  ["the pushes", /\/activity\?per_page/],
  ["the pushes to the PR's branch", /\/activity\?ref=/],
  ["the PRs", /\/pulls\?state=all/],
  ["the default branch", /^repos\/[^/]+\/[^/]+$/],
  ["the default branch's commits", /\/commits\?sha=/],
  ["a commit's check runs", /\/check-runs\?per_page/],
  ["a commit's statuses", /\/status\?per_page/],
  ["what happened to a PR", /\/issues\/\d+\/events\?/],
];
for (const [what, read] of READS) {
  test(`a PR waits while GitHub doesn't tell ${what}: refused, not found, moved, down, or an answer of another shape`, async () => {
    const k = vercel(60);
    const change = await k.enqueue(6);
    k.clock.ms += 16 * MINUTE;
    const answer = k.gh.answer.bind(k.gh);
    let [asked, wrong]: [number, GhOut | undefined] = [0, undefined];
    k.gh.answer = (args) => (wrong && args.some((a) => read.test(a)) ? (asked++, wrong) : answer(args));
    const goes = async () => {
      k.train.ciHistory.clear();
      k.train.silentHeads.clear();
      return await k.train.withoutCi(change, "main", true).catch(() => false);
    };
    for (const reported of [true, false]) {
      if (!reported) {
        k.gh.provider = () => [];
        k.train.github.reported.clear();
      }
      expect(await goes()).toBe(true);
      // Nothing that happened to a PR matters where nothing ever reported.
      if (!reported && what === "what happened to a PR") break;
      // A repo may have no push to tell, in years; nothing says then that a provider is gone.
      const none = ["the PRs", "the default branch's commits"].includes(what) || (reported && what.startsWith("the pushes")) ? ["[]"] : [];
      for (const w of [httpError(403, "Resource not accessible by integration"), httpError(404, "Not Found"), httpError(301, "Moved Permanently"), httpError(502, "Bad Gateway"), ...["{}", "null", "", ...none].map((stdout) => ({ exitCode: 0, stdout, stderr: "" }))]) {
        [asked, wrong] = [0, w];
        expect([w.stdout, await goes(), asked > 0]).toEqual([w.stdout, false, true]);
        wrong = undefined;
      }
    }
  });
}

for (const [what, names] of [["a hundred jobs", 100], ["a hundred jobs, two of one name", 99]] as const) test(`a commit whose list of checks is full at ${what} may have more: the PR waits at each look, also when that commit is a day old`, async () => {
  for (const age of [60, 25 * 60]) {
    const k = vercel(60);
    const other = pushOf(k, 7, age, { updatedAt: new Date(k.clock.ms - age * MINUTE).toISOString() });
    k.gh.provider = () => [];
    k.gh.runs = (sha) => (sha === other ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `job ${i % names}`, status: "completed", conclusion: "success", app: { slug: "github-actions" } })) : []);
    const change = await k.enqueue(6);
    k.clock.ms += 16 * MINUTE;
    const looks = [await k.train.withoutCi(change, "main", true), await k.train.withoutCi(change, "main", true)];
    await k.settle();
    expect([age, looks, merges(k)]).toEqual([age, [false, false], []]);
  }
});

test("the note names a required check by where an open PR's head has it, not by another check on main", async () => {
  const k = vercel();
  const [other, last, at] = [pushOf(k, 7, 300), k.gh.headOf("main")!, k.clock.ms - 290 * MINUTE];
  burstOf(k, 100, 1);
  Object.defineProperty(k.gh, "required", { get: () => ["Vercel"] });
  k.gh.provider = (sha) => (sha === other ? [["Vercel", "success", at]] : sha === last ? [["deploy", "success", at + 60 * MINUTE]] : []);
  expect(await run6(k)).toEqual([]);
  expect(notes(k)).toContain(`The last check seen was Vercel (ci.example.invalid), on ${other.slice(0, 12)}.`);
  expect(notes(k)).not.toContain("which no recent commit shows");
});

test("a PR just marked ready gets its 15 minutes again: a provider may skip drafts", async () => {
  const k = vercel(100);
  k.gh.pushedAt.set(k.gh.headOf("fleetd/T6-x")!, k.clock.ms - 60 * MINUTE);
  const change = await k.enqueue(6);
  expect(await k.train.withoutCi(change, "main", true)).toBe(true);
  k.gh.pullEvents.push([6, "ready_for_review", new Date(k.clock.ms - 5 * MINUTE).toISOString()]);
  expect(await k.train.withoutCi(change, "main", true)).toBe(false);
  k.clock.ms += 11 * MINUTE;
  expect(await k.train.withoutCi(change, "main", true)).toBe(true);
});

test("the note names the commit of a check that the train last read by main's name", async () => {
  const k = kit();
  k.gh.noCi = true;
  const [now, tip] = [k.clock.ms, k.gh.headOf("main")!];
  k.gh.pushedAt.set(tip, now - 30 * MINUTE);
  k.gh.runs = (sha) => {
    if (sha !== "main" && sha !== tip) return [];
    const done = k.clock.ms >= now + 13 * MINUTE;
    return [check({ name: "build", app: { slug: "circleci" }, status: done ? "completed" : "in_progress", conclusion: done ? "success" : null, started_at: new Date(now - 20 * MINUTE).toISOString(), completed_at: done ? new Date(now + 13 * MINUTE).toISOString() : null })];
  };
  pushOf(k, 6, 10);
  await run6(k);
  expect(notes(k)).toContain(`The last check seen was build (circleci), on ${tip.slice(0, 12)}.`);
});

test("a commit status read by a branch's name is kept with its commit", async () => {
  const k = vercel();
  await k.train.github.statuses(REPO, "main");
  expect([...k.train.github.reported.get(REPO)!.values()].flatMap(({ on }) => [...on.keys()])).toEqual([k.gh.headOf("main")!]);
});

test("GitHub's list of pushes is full at a hundred, removed branches counted", async () => {
  const k = kit();
  const listed = async (count: number, gone: number) => {
    burstOf(k, count, 1, gone);
    const { pushes, more } = await k.train.github.pushes(REPO, "fleetd/T8-x");
    return [pushes.length, more];
  };
  expect([await listed(99, 0), await listed(100, 0), await listed(100, 1)]).toEqual([[99, false], [100, true], [99, true]]);
});

test("a provider that is gone on a repo with 100 pushes: the train's next look within ten minutes reads the head's checks alone", async () => {
  const k = vercel(60);
  const log = join(k.origin, "logs/refs/heads/fleetd/T5-x");
  const older = Array.from({ length: 97 }, (_, i) => `${i + 1}`.padStart(40, "a"));
  writeFileSync(log, older.map((sha) => `${"0".repeat(40)} ${sha} x <x@example.invalid> 0 +0000\tpush\n`).join("") + readFileSync(log, "utf8"));
  for (const [i, sha] of older.entries()) k.gh.pushedAt.set(sha, k.clock.ms - (300 - i) * MINUTE);
  k.clock.ms += 20 * MINUTE;
  const change = await k.enqueue(6);
  const calls = async () => {
    const from = k.gh.calls.length;
    expect(await k.train.withoutCi(change, "main")).toBe(true);
    return k.gh.calls.slice(from).filter((c) => c.some((a) => /\/(check-runs|status|statuses|activity)\b/.test(a))).length;
  };
  k.train.ciHistory.clear();
  // Each of the 100 commits has two reads, check runs and statuses; the PR's push list and the repo's are two more.
  expect([await calls(), await calls()]).toEqual([204, 3]);
});

const iso = (hour: number) => new Date(hour * HOUR).toISOString();
const NOW = 13;
/** A PR with its pushes, by commit, each at an hour; it opened with the first of them unless said. */
type Row = { on: Record<string, number>; opened?: number; closed?: number; updated?: number; draft?: boolean; fork?: boolean; ref?: string };
/** Where `build` reported and when, the PR's own row and the others', the pushes to other branches, and what the train read before. */
type Repo = { build: Record<string, number>; mine?: Row; prs?: Row[]; onMain?: Record<string, number>; branches?: Record<string, number>; known?: Known; more?: boolean; now?: number } & Partial<History>;
/** It is hour 13, and the PR's head `now` was pushed at 12 unless said. */
function repo({ build, mine = { on: { now: 12 } }, prs = [], onMain = { tip: 0 }, branches = {}, known, more = false, ...over }: Repo): History {
  const rows = [mine, ...prs].map((r, i) => {
    const pushes = Object.entries(r.on).map(([sha, hour]) => ({ sha, at: hour * HOUR, branch: r.ref ?? `pr${i}` })).sort((a, b) => b.at - a.at);
    const pull = {
      number: i, draft: r.draft === true, head: { ref: r.ref ?? `pr${i}`, sha: pushes[0]!.sha, repo: { full_name: r.fork ? "someone/app" : "acme/app" } },
      created_at: iso(r.opened ?? pushes.at(-1)!.at / HOUR), closed_at: r.closed === undefined ? null : iso(r.closed), updated_at: iso(r.updated ?? r.closed ?? pushes[0]!.at / HOUR),
    };
    return { pull, pushes: r.fork ? [] : pushes };
  });
  const on = (branch: string, at: Record<string, number>) => Object.entries(at).map(([sha, hour]) => ({ sha, at: hour * HOUR, branch }));
  const pushes = [...rows.flatMap((r) => r.pushes), ...on("main", onMain), ...on("spare", branches)].sort((a, b) => b.at - a.at);
  return {
    repo: "acme/app", heads: ["now"], pr: async () => rows[0]!, acts: async () => [["labeled", NOW * HOUR]], main: async () => Object.keys(onMain).reverse().slice(0, 10),
    pulls: async () => ({ pulls: rows.map((r) => r.pull), more: false }), open: async () => rows.filter((r) => !r.pull.closed_at).map((r) => r.pull.head.sha), pushes: async () => ({ pushes, more }), known: () => known,
    checks: async (sha) => ({ runs: [], statuses: build[sha] === undefined ? [] : [{ context: "build", state: "success", target_url: "https://ci.example.com/x", updated_at: iso(build[sha]) }] }),
    ...over,
  };
}
/** What happened to each PR, by its place in the row, at an hour. */
const acts = (of: Record<number, [string, number][]>): History["acts"] => async (n) => (of[n] ?? []).map(([act, hour]) => [act, hour * HOUR]);
/** The commit whose check a PR waits for, that it waits with no check known, or that nothing is waited for. */
const waited = async (r: Repo) => {
  const { waits, gone } = await otherCi(repo(r), (r.now ?? NOW) * HOUR);
  return waits?.sha ?? (gone ? "gone" : "unknown");
};
/** What the train has read: `build` of each provider, at that hour on that commit. */
const readOf = (...seen: [provider: string, sha: string, hour: number][]): Known => {
  const known: Known = new Map();
  for (const [provider, sha, hour] of seen) remember(known, sha, { runs: [], statuses: [{ context: "build", state: "success", target_url: `https://${provider}/x`, updated_at: iso(hour) }], sha });
  return known;
};
/** Vercel reported on main at hour 1, and `sha` has as many of GitHub Actions' runs as a host lists. */
const full = (on: string): History["checks"] => async (sha) => ({ runs: sha === on ? Array.from({ length: 100 }, (_, i) => check({ name: `job ${i}` })) : [], statuses: sha === "tip" && on !== "now" ? [{ context: "build", state: "success", updated_at: iso(1) }] : [] });
const burst = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`main${i}`, 11.9 + i / 10_000]));

for (const [what, got, r] of [
  // Its last report was at hour 1. Two heads silent since, of this PR or another.
  ["silent on this PR's two heads", "gone", { build: { tip: 1 }, mine: { on: { old: 10, now: 12 } } }],
  ["silent on this PR's head and another's", "gone", { build: { tip: 1 }, prs: [{ on: { a: 10 } }] }],
  ["silent on another PR's head after it reported on one", "gone", { build: { a: 1 }, prs: [{ on: { a: 0.9, b: 10 } }] }],
  ["silent on a closed PR's head", "gone", { build: { tip: 1 }, prs: [{ on: { a: 10 }, closed: 10.5 }] }],
  ["silent on this PR's head alone", "tip", { build: { tip: 1 } }],
  ["silent on two heads, one of them before its last report", "a", { build: { a: 11 }, prs: [{ on: { b: 10 } }, { on: { a: 10.9 } }] }],
  ["late: silent on this PR's head for six minutes", "tip", { build: { tip: 1 }, mine: { on: { now: 12.9 } }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["late: this PR opened six minutes ago with an old push", "tip", { build: { tip: 1 }, mine: { on: { now: 9 }, opened: 12.9 }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["one outage over a burst of pushes", "tip", { build: { tip: 1 }, prs: [{ on: { a: 11.9 } }, { on: { b: 12.1 } }] }],
  ["a commit pushed twice, and to two PRs", "tip", { build: { tip: 1 }, prs: [{ on: { now: 10 } }, { on: { now: 8 } }] }],
  // A head that had no 15 minutes of its own: replaced, or its PR closed.
  ["another head was replaced within minutes, by one closed within minutes", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10, b: 10.1 }, closed: 10.2 }] }],
  // The provider came at hour 11.
  ["a provider added after another PR's head", "tip", { build: { tip: 11 }, prs: [{ on: { a: 9 } }, { on: { b: 10 } }] }],
  // Drafts, and what was one until just now.
  ["another PR is a draft", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 }, draft: true }] }],
  ["another PR was marked ready six minutes ago", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], acts: acts({ 1: [["ready_for_review", 12.9]] }) }],
  ["another PR got this base six minutes ago", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], acts: acts({ 1: [["base_ref_changed", 12.9]] }) }],
  ["this PR was marked ready six minutes ago", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }], acts: acts({ 0: [["ready_for_review", 12.9]] }) }],
  // Ready at hour 12: that is when the other PR's own time ends, whenever each was pushed, and whatever is read first.
  ["another PR was marked ready after a third one closed", "gone", { build: { tip: 1 }, mine: { on: { now: 12.9 }, draft: true, updated: 12 }, now: 13.2, prs: [{ on: { a: 10 } }, { on: { b: 11 }, closed: 11.5 }], acts: acts({ 1: [["ready_for_review", 12]] }) }],
  ["this PR, the older one, was marked ready half an hour after the other's push", "gone", { build: { tip: 1 }, mine: { on: { now: 10 } }, prs: [{ on: { a: 12 } }], acts: acts({ 0: [["ready_for_review", 12.5]] }) }],
  ["this PR was pushed minutes after the other, and marked ready half an hour later", "gone", { build: { tip: 1 }, prs: [{ on: { a: 11.9 } }], acts: acts({ 0: [["ready_for_review", 12.5]] }) }],
  ["the other PR was pushed minutes after this one, and marked ready half an hour later", "gone", { build: { a: 1 }, mine: { on: { now: 11.9 } }, prs: [{ on: { a: 1, b: 12 } }], acts: acts({ 1: [["ready_for_review", 12.5]] }) }],
  ["a closed PR's head is a second PR's too, marked ready minutes after this PR's push", "gone", { build: { tip: 1 }, prs: [{ on: { a: 10 }, closed: 10.5 }, { on: { a: 11 } }], acts: acts({ 2: [["ready_for_review", 12.1]] }) }],
  ["both were marked ready within minutes of each other", "tip", { build: { tip: 1 }, mine: { on: { now: 10 } }, prs: [{ on: { a: 11 } }], acts: acts({ 0: [["ready_for_review", 12.5]], 1: [["ready_for_review", 12.6]] }) }],
  // Closed at 10.05 and pushed to while closed: its earlier heads were an open PR's for three minutes.
  ["this PR was reopened after two of its three pushes", "tip", { build: { tip: 2 }, mine: { on: { a: 10, b: 11, now: 12 } }, acts: acts({ 0: [["closed", 10.05], ["reopened", 12.5]] }) }],
  ["another PR was reopened after two of its three pushes", "tip", { build: { tip: 2 }, mine: { on: { now: 12.7 } }, prs: [{ on: { a: 10, b: 11, c: 12.3 } }], acts: acts({ 1: [["closed", 10.05], ["reopened", 12.5]] }) }],
  ["another PR was reopened, and silent for long since", "gone", { build: { tip: 2 }, prs: [{ on: { a: 10 } }], acts: acts({ 1: [["closed", 10.05], ["reopened", 11]] }) }],
  ["this PR's events can't all be told", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], acts: async () => undefined }],
  // What isn't a PR's head: neither silence nor a report.
  ["main's pushes are silent", "tip", { build: { tip: 1 }, onMain: { tip: 0, a: 9, b: 10, c: 11 } }],
  ["a branch with no PR and a batch's are silent", "tip", { build: { tip: 1 }, branches: { a: 10 }, prs: [{ on: { b: 11 }, ref: "fleetd/train/batch" }] }],
  ["it still reports on main alone", "gone", { build: { tip: 1, b: 12.5 }, onMain: { tip: 0, b: 12.4 }, prs: [{ on: { a: 10 } }] }],
  ["it still reports on batches alone", "gone", { build: { tip: 1, b: 12.5 }, prs: [{ on: { a: 10 } }, { on: { b: 12.4 }, ref: "fleetd/train/batch" }] }],
  ["the repo's first PR, and it only ever reported on main", "b", { build: { tip: 1, b: 11 }, onMain: { tip: 0, b: 10.9 } }],
  // A PR's commit that main took as it was: its report is the PR's, also one that came after.
  ["its last report was on a PR's head that is main's now", "a", { build: { tip: 1, a: 11.5 }, onMain: { tip: 0, a: 11.2 }, prs: [{ on: { a: 11 }, closed: 11.2 }, { on: { b: 10 } }] }],
  // Forks: their pushes aren't told.
  ["a fork's head has a newer report", "a", { build: { tip: 1, a: 11.5 }, prs: [{ on: { b: 10 } }, { on: { a: 11 }, fork: true }] }],
  ["a fork's head is silent", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 }, fork: true }] }],
  ["this PR is a fork's, silent after two other heads", "gone", { build: { tip: 1 }, mine: { on: { now: 12 }, fork: true }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["this PR is a fork's that changed six minutes ago", "tip", { build: { tip: 1 }, mine: { on: { now: 12 }, updated: 12.9, fork: true }, prs: [{ on: { a: 10 } }, { on: { b: 11 } }] }],
  ["a fork's head has the newest report, and is on a branch with no PR too", "a", { build: { tip: 2, a: 11.25 }, branches: { a: 11.5 }, prs: [{ on: { b: 10 } }, { on: { a: 11 }, fork: true }] }],
  // This PR's push is three minutes old, and nothing else reported.
  ["only the tenth newest of the other heads has a report", "a", { build: { a: 11.99 }, mine: { on: { now: 12 } }, now: 12.05, prs: [{ on: { a: 11 } }, ...Array.from({ length: 9 }, (_, i) => ({ on: { [`p${i}`]: 11.9 + i / 100 } }))] }],
  ["only a fork's head has a report", "a", { build: { a: 11.99 }, now: 12.05, prs: [{ on: { a: 11 }, fork: true }] }],
  // What the train read before.
  ["a report read before, on a commit not listed now", "left", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "left", 10.5]) }],
  ["a report read before is its only one, and two heads are silent since", "gone", { build: {}, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "left", 1]) }],
  ["its thousand newer reports on PRs are kept, not main's first one", "p1000", { build: {}, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "tip", 1], ...Array.from({ length: 1000 }, (_, i) => ["ci.example.com", `p${i + 1}`, i < 999 ? 11.5 : 11.6] as [string, string, number])) }],
  ["main's report was first read at hour 2, and is newer on the same commit now", "gone", { build: { tip: 11 }, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "tip", 2], ["ci.example.com", "tip", 11]) }],
  ["another provider's check of the same name is still there", "old", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], known: readOf(["other.example.com", "old", 11]) }],
  // The list of pushes is full: CI on what came before it may have reported until 45 minutes after.
  ["a full list of pushes from hour 9.5", "tip", { build: { tip: 1 }, onMain: { tip: 9.5 }, prs: [{ on: { a: 10 } }], more: true }],
  ["a full list of pushes from hour 9", "gone", { build: { tip: 1 }, onMain: { tip: 9 }, prs: [{ on: { a: 10 } }], more: true }],
  ["a hundred pushes to main hide the rest", "tip", { build: { tip: 1 }, onMain: burst, more: true, known: readOf(["ci.example.com", "tip", 1]), prs: [{ on: { a: 11.95 } }] }],
  // What the host doesn't tell.
  ["no push is told", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], pushes: async () => ({ pushes: [], more: false }) }],
  ["a report read before, and no push is told", "left", { build: {}, known: readOf(["ci.example.com", "left", 1]), pushes: async () => ({ pushes: [], more: false }) }],
  ["a report on another PR's head, and no push is told", "a", { build: { a: 10.5 }, prs: [{ on: { a: 10 } }], pushes: async () => ({ pushes: [], more: false }) }],
  ["nothing ever reported", "gone", { build: {} }],
  ["nothing ever reported, and no push is told", "gone", { build: {}, pulls: async () => ({ pulls: [], more: false }), pushes: async () => ({ pushes: [], more: false }) }],
  ["nothing ever reported, and the lists of pushes and PRs are full", "gone", { build: {}, more: true, pulls: async () => ({ pulls: [], more: true }) }],
  // A list that can't be whole. A hundred removed branches fill the list of pushes, and none is told.
  ["a hundred removed branches, and a report read before", "left", { build: {}, prs: [{ on: { a: 10 } }], known: readOf(["ci.example.com", "left", 1]), pushes: async () => ({ pushes: [], more: true }) }],
  ["a hundred removed branches, and a report on another PR's head", "a", { build: { a: 10.5 }, prs: [{ on: { a: 10 } }], pushes: async () => ({ pushes: [], more: true }) }],
  ["a hundred removed branches, and no report known", "unknown", { build: {}, pushes: async () => ({ pushes: [], more: true }) }],
  ["the list of PRs hasn't this one", "unknown", { build: {}, pulls: async () => ({ pulls: [], more: false }) }],
  ["the default branch has no commit", "unknown", { build: {}, main: async () => [] }],
  ["another head has a hundred check runs, so its report may not be listed", "tip", { build: { tip: 1 }, prs: [{ on: { a: 10 } }], checks: full("a") }],
  ["this head has a hundred check runs", "unknown", { build: {}, checks: full("now") }],
  ["main's commit has a hundred check runs, and no other report is known", "unknown", { build: {}, checks: async (sha) => ({ ...(await full("tip")(sha)), statuses: [] }) }],
  ["the repo was renamed, so each PR's own repo has another name", "tip", { build: { tip: 1 }, mine: { on: { now: 12 }, fork: true }, prs: [{ on: { a: 10 }, fork: true }] }],
] as [string, string, Repo][]) test(`a provider is ${got === "gone" ? "not waited for" : "waited for"}: ${what}`, async () => {
  expect(await waited(r)).toBe(got);
});

/** Whole numbers below `n`, the same on every run. */
const rolls = (seed: number) => (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) % n;
test("over made-up orders of pushes, openings, closings, drafts and readies, a provider is gone by the plain rule, and never while it reports", async () => {
  type Act = [tick: number, act: string, sha?: string];
  // A tick is five minutes, so a head's wait is three. The provider's first report is main's, at tick 0.
  const [at, roll] = [(tick: number) => 10 * HOUR + tick * 5 * MINUTE, rolls(7)];
  let gone = 0;
  for (let world = 0; world < 4000; world++) {
    const prs: Act[][] = [[], [], [], []];
    let now = 1;
    for (let i = 6 + roll(10); i > 0; i--, now += 1 + roll(4)) {
      const pr = prs[roll(4)]!;
      const last = (...of: string[]) => pr.findLast(([, act]) => of.includes(act));
      const [head, open, draft] = [last("push")?.[2], last("opened", "closed", "reopened"), last("converted_to_draft", "ready_for_review")?.[1] === "converted_to_draft"];
      const act = ["push", "push", "open", "draft"][head ? roll(4) : 0]!;
      const sha = "abcd"[roll(4)]!;
      if (act === "push" && sha !== head) pr.push([now, "push", sha]);
      if (act === "open") pr.push([now, !open ? "opened" : open[1] === "closed" ? "reopened" : "closed"]);
      if (act === "draft") pr.push([now, draft ? "ready_for_review" : "converted_to_draft"]);
    }
    /** At each tick of a PR: its head and that one's push while it is open, whether it's a draft, and its last start. */
    const lives = prs.map((acts) => {
      let [sha, pushed, open, draft, start] = ["", 0, false, false, 0];
      return Array.from({ length: now + 1 }, (_, tick) => {
        for (const [when, act, to] of acts) if (when === tick) {
          if (act === "push") [sha, pushed] = [to!, tick];
          if (act === "opened" || act === "closed" || act === "reopened") open = act !== "closed";
          if (act === "converted_to_draft" || act === "ready_for_review") draft = act === "converted_to_draft";
          if (act === "opened" || act === "reopened" || act === "ready_for_review") start = tick;
        }
        return { sha, pushed, open, draft, start };
      });
    });
    const mine = lives[0]![now]!;
    if (!mine.open) continue;
    const rows = prs.map((acts, n) => ({ acts, n, opened: acts.find(([, act]) => act === "opened")?.[0], pushes: acts.filter(([, act]) => act === "push").map(([tick, , sha]) => ({ sha: sha!, at: at(tick), branch: `pr${n}` })).reverse() }));
    const waits = async (build: Record<string, number>) => {
      const pulls = rows.filter((r) => r.opened !== undefined).map(({ acts, n, opened, pushes }) => ({
        number: n, draft: lives[n]![now]!.draft, head: { ref: `pr${n}`, sha: pushes[0]!.sha, repo: { full_name: "acme/app" } }, created_at: new Date(at(opened!)).toISOString(),
        updated_at: new Date(at(acts.at(-1)![0])).toISOString(), closed_at: lives[n]![now]!.open ? null : new Date(at(acts.findLast(([, act]) => act === "closed")![0])).toISOString(),
      }));
      const pushes = rows.flatMap((r) => r.pushes).sort((a, b) => b.at - a.at);
      const h = repo({
        build: Object.fromEntries(Object.entries({ tip: 0, ...build }).map(([sha, tick]) => [sha, at(tick) / HOUR])), heads: [mine.sha], pr: async () => ({ pull: pulls.find((p) => p.number === 0)!, pushes: rows[0]!.pushes }),
        pulls: async () => ({ pulls, more: false }), pushes: async () => ({ pushes, more: false }), acts: async (n) => prs[n]!.map(([tick, act]) => [act, at(tick)]),
      });
      return (await otherCi(h, at(now))).waits !== undefined;
    };
    // It stopped after main's report, or after one on some PR's head.
    const reportedAt = 1 + roll(now);
    const seen = roll(2) === 0 ? undefined : lives[roll(4)]![reportedAt];
    const build = seen?.open ? { [seen.sha]: reportedAt } : {};
    const silent = lives.flatMap((life) => life.flatMap((x, tick) => {
      const [end, before] = [life[now]!, life[tick - 1]];
      const starts = tick === end.start || (tick > end.start && x.pushed !== before?.pushed);
      const stays = tick + 3 <= now && [0, 1, 2].every((k) => life[tick + k]!.open && life[tick + k]!.pushed === x.pushed);
      return starts && stays && !end.draft && !(x.sha in build) && x.pushed > (seen?.open ? reportedAt : 0) ? [{ sha: x.sha, tick }] : [];
    }));
    const isGone = !(mine.sha in build) && now - Math.max(mine.pushed, mine.start) >= 3 && silent.some((a) => silent.some((b) => a.sha !== b.sha && b.tick - a.tick >= 3));
    expect([world, await waits(build)]).toEqual([world, !isGone]);
    gone += Number(isGone);
    // One that still reports, within ten minutes on each head of a ready PR, but is late on one commit.
    const [late, healthy] = ["abcd"[roll(4)]!, {} as Record<string, number>];
    for (const life of lives) for (const [tick, x] of life.entries()) if (x.open && !x.draft && x.sha !== late && (x.pushed === tick || x.start === tick) && tick + 2 <= now) healthy[x.sha] = Math.max(healthy[x.sha] ?? 0, tick + 1 + roll(2));
    expect([world, await waits(healthy)]).toEqual([world, true]);
  }
  expect(gone).toBeGreaterThan(100);
});

test("a report with no time never makes a provider gone, nor does a read that fails", async () => {
  const gone: Repo = { build: { tip: 1 }, prs: [{ on: { a: 10 } }] };
  expect(await waited(gone)).toBe("gone");
  const { checks } = repo(gone);
  expect(await waited({ ...gone, checks: async (sha) => ({ runs: [], statuses: (await checks(sha)).statuses.map((s) => ({ ...s, updated_at: undefined })) }) })).toBe("tip");
  const fails = async () => { throw new Error("502"); };
  for (const read of ["pr", "main", "pulls", "pushes", "acts", "checks"] as const) await expect(waited({ ...gone, [read]: fails })).rejects.toThrow("502");
  await expect(waited({ ...gone, checks: async (sha) => (sha === "a" ? fails() : checks(sha)) })).rejects.toThrow("502");
});

test("each listed head is read once, in a repo where nothing reports and in one whose provider is gone", async () => {
  const own = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`p${i}`, i / 10]));
  const reads = async (build: Record<string, number>) => {
    const read: string[] = [];
    const r: Repo = { build, prs: [{ on: { a: 10 } }, { on: own }] };
    const { checks } = repo(r);
    await waited({ ...r, checks: (sha) => (read.push(sha), checks(sha)) });
    return [read.length, new Set(read).size];
  };
  // The PRs' 52 heads and main's.
  expect([await reads({}), await reads({ tip: 9 })]).toEqual([[53, 53], [53, 53]]);
});

test("a PR's head that is still silent a day after the last thing on its PR isn't read again until something happens there", async () => {
  const k = vercel();
  const [old, newer] = [pushOf(k, 5, 25 * 60, { updatedAt: new Date(k.clock.ms - 25 * HOUR).toISOString() }), pushOf(k, 7, 60)];
  k.clock.ms += 20 * MINUTE;
  const change = await k.enqueue(6);
  const reads = async (sha: string) => {
    const from = k.gh.calls.length;
    await k.train.withoutCi(change, "main", true);
    return k.gh.calls.slice(from).filter((c) => c.some((a) => a.includes(`/commits/${sha}/`))).length;
  };
  k.gh.provider = () => [];
  k.train.github.reported.clear();
  k.train.silentHeads.clear();
  k.train.ciHistory.clear();
  // Its check runs and its statuses.
  expect([await reads(old), await reads(newer), await reads(old)]).toEqual([2, 2, 0]);
  k.gh.pulls.get(5)!.updatedAt = new Date(k.clock.ms).toISOString();
  // The train's next look is only a day after that, and finds what came in between.
  k.clock.ms += 27 * HOUR;
  expect([await reads(old), await reads(old)]).toEqual([2, 0]);
});

test("a note promises that one more push settles it only where it does", async () => {
  const note = async (r: Repo) => seenText(await lastSeen(repo(r), NOW * HOUR, []), []);
  expect(await note({ build: { tip: 1 } })).toContain("one more push to a pull request that is ready and not a fork's settles it");
  // Another PR's report is newer than this PR's push; or this PR was marked ready just now.
  for (const r of [{ build: { a: 12.5 }, prs: [{ on: { a: 11 } }] }, { build: { tip: 1 }, acts: acts({ 0: [["ready_for_review", 12.9]] }) }] as Repo[]) {
    expect(await note(r)).toEndWith("If its provider is gone, the train stops waiting for it after two pull request heads pushed since, each silent for 15 minutes");
  }
  expect(await note({ build: { tip: 1 }, pushes: async () => ({ pushes: [], more: false }) })).toBe("The last check seen was build (ci.example.com), on tip");
});

test("each check's reports are kept by its provider and commit, a commit's newest; one with no time or commit isn't", () => {
  const known: Known = new Map();
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
  const shown = (url: string, updated_at?: string) => ({ runs: [check()], statuses: [{ context: "build", state: "success", target_url: url, updated_at }] });
  remember(known, a, shown("https://a.example.com/1", iso(5)));
  remember(known, b, shown("https://a.example.com/2", iso(3)));
  remember(known, a, shown("https://a.example.com/3", iso(4)));
  remember(known, c, shown("https://c.example.com/4"));
  // Asked by a branch's name: the host doesn't say which commit it was, or does.
  remember(known, "main", shown("https://b.example.com/5", iso(6)));
  remember(known, "main", { ...shown("https://b.example.com/5", iso(6)), sha: b });
  remember(known, "main", { runs: [check({ name: "test", app: { slug: "circleci" }, completed_at: iso(7), head_sha: b })], statuses: [] });
  expect([...known.values()].map(({ on }) => [...on.values()].map((s) => [s.provider, s.sha, s.at! / HOUR]))).toEqual([[["a.example.com", a, 5], ["a.example.com", b, 3]], [["b.example.com", b, 6]], [["circleci", b, 7]]]);
  // A busy check's oldest reports are let go, not those read first.
  for (let i = 0; i < 1001; i++) remember(known, `${i}`.padStart(40, "0"), shown("https://b.example.com/6", iso(5)));
  expect([...known.values()].map(({ on }) => on.size)).toEqual([2, 1000, 1]);
  expect([...known.values()][1]!.on.has(b)).toBe(true);
});

test("a note says where the check reported last: on the PR, the default branch or another PR", async () => {
  const at = async (build: Record<string, number>, wanted: string[]) => (await lastSeen(repo({ build, mine: { on: { old: 1, now: 8 } }, onMain: { before: 0, tip: 2 }, prs: [{ on: { other: 3.9 } }] }), 9 * HOUR, wanted))?.sha;
  for (const wanted of [["build"], []]) {
    expect(await at({ old: 3, tip: 2, before: 1 }, wanted)).toBe("old");
    expect(await at({ old: 1, tip: 2, before: 3 }, wanted)).toBe("before");
    expect(await at({ old: 1, tip: 2, before: 3, other: 4 }, wanted)).toBe("other");
  }
});

test("a note names a check asked for by name, or says that none is known", async () => {
  const h = repo({ build: {}, onMain: { a: 0 }, checks: async (sha) => ({ runs: sha === "a" ? [check({ name: "test" })] : [], statuses: [] }) });
  expect(seenText(await lastSeen(h, 0, []), [])).toBe("The last check seen was test (github-actions), on a");
  expect(seenText(await lastSeen(h, 0, ["build"]), ["build"])).toBe("It waits for build, which no recent commit shows. The last check seen was test (github-actions), on a");
  expect(seenText(await lastSeen(repo({ build: {} }), 0, []), [])).toBe("No earlier check is known on this repo");
  // It ran on an open fork's PR alone, and main has a newer check of another name.
  const fork = repo({ build: { f: 2 }, prs: [{ on: { f: 1 }, fork: true }] });
  const wide = { ...fork, checks: async (sha: string) => (sha === "tip" ? { runs: [check({ name: "deploy", completed_at: iso(3) })], statuses: [] } : fork.checks(sha)) };
  expect(seenText(await lastSeen(wide, NOW * HOUR, ["build"]), ["build"])).toBe("The last check seen was build (ci.example.com), on f");
  // It ran on main too: the newer of the two is named.
  for (const [tip, sha] of [[1.5, "f"], [2.5, "tip"]] as const) {
    const both = repo({ build: { f: 2, tip }, prs: [{ on: { f: 1 }, fork: true }] });
    expect(seenText(await lastSeen(both, NOW * HOUR, ["build"]), ["build"])).toBe(`The last check seen was build (ci.example.com), on ${sha}`);
  }
});
