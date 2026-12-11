// Freezes the bench's cases from this workspace's real history, before its 30-day window drops them:
//
//   npm run bench:freeze --prefix tests/lab [-- --size 50 --cloud 10]
//
// Run it in a fleetd agent of the bot (it reads past orders through the agent's own node, `agents`) with a gh login
// that reads both repos. It takes the writers whose one PR merged, reads what happened to each (the reviews it took,
// whether one blocked it, a revert, a later "Fixes a bug from: #<pr>"), keeps the briefs a throwaway hub with local
// git can replay, and picks a mix of repos, sizes, areas and outcomes. The cases go to the bench home (cases.json, 0600)
// and to the bot's private `bench-cases` report; the raw reads stay under the bench home's raw/ for a later freeze.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { areaOf, BENCH_HOME, type Case, CASES_REPORT, casesReport, GITHUB, type History, isTest, notReplayable, type Repo, saveCases, scrub, sizeOf } from "./cases.ts";
import { inAgent, nodeTool } from "./node.ts";
import { ensureMirror, git, hasCommit, mirrorDir } from "./repos.ts";

const { values: opts } = parseArgs({
  options: {
    size: { type: "string", default: "50" },
    cloud: { type: "string", default: "10" },
    /** Read GitHub's PR lists again even when today's are kept. */
    refresh: { type: "boolean", default: false },
    /** Write the cases here only, not to the report. */
    "no-publish": { type: "boolean", default: false },
  },
});
const SIZE = Number(opts.size);
const CLOUD = Number(opts.cloud);
const RAW = path.join(BENCH_HOME, "raw");

interface Pr {
  number: number;
  title: string;
  headRefName: string;
  state: string;
  labels: Array<{ name: string }>;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeCommit: { oid: string } | null;
  body: string;
}

interface Task {
  taskId: string;
  kind: string;
  state: string;
  title: string;
  prompt?: string;
  base?: { sha: string };
  paths?: Array<string>;
  profile?: string;
  pr?: string;
  createdAt?: string;
  startedAt?: string;
  endedAt?: string;
  workstreamId?: string;
  result?: { prUrl?: string; tail?: string; status?: string };
}

const log = (line: string) => process.stdout.write(`${line}\n`);

const cached = <A>(file: string, read: () => A): A => {
  const at = path.join(RAW, file);
  if (fs.existsSync(at)) return JSON.parse(fs.readFileSync(at, "utf8")) as A;
  const value = read();
  fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
  fs.writeFileSync(at, JSON.stringify(value), { mode: 0o600 });
  return value;
};

const cachedAsync = async <A>(file: string, read: () => Promise<A>): Promise<A> => {
  const at = path.join(RAW, file);
  if (fs.existsSync(at)) return JSON.parse(fs.readFileSync(at, "utf8")) as A;
  const value = await read();
  fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
  fs.writeFileSync(at, JSON.stringify(value), { mode: 0o600 });
  return value;
};

/** The repo's last 1000 PRs, as GitHub lists them (kept for the day). */
const prsOf = (repo: Repo): Array<Pr> => {
  const file = `prs-${repo}-${new Date().toISOString().slice(0, 10)}.json`;
  if (opts.refresh) fs.rmSync(path.join(RAW, file), { force: true });
  return cached(file, () =>
    JSON.parse(
      execFileSync(
        "gh",
        ["pr", "list", "--repo", GITHUB[repo], "--state", "all", "--limit", "1000", "--json", "number,title,headRefName,state,labels,createdAt,mergedAt,closedAt,additions,deletions,changedFiles,mergeCommit,body"],
        { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      ),
    ) as Array<Pr>,
  );
};

const taskOf = (id: string) =>
  cachedAsync<Task | null>(`tasks/${id}.json`, async () => {
    try {
      const out = await nodeTool("task_list", { taskId: id });
      return ((out.tasks as Array<Task> | undefined) ?? [])[0] ?? null;
    } catch (error) {
      if ((error as { code?: string }).code === "not_found") return null;
      throw error;
    }
  });

const workstreamOf = (id: string) =>
  cachedAsync<Array<Task>>(`workstreams/${id}.json`, async () => ((await nodeTool("task_list", { workstreamId: id })).tasks as Array<Task> | undefined) ?? []);

/** Up to `n` at once. */
const pool = async <A, B>(items: ReadonlyArray<A>, n: number, each: (a: A) => Promise<B>): Promise<Array<B>> => {
  const out: Array<B> = new Array(items.length);
  let at = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (at < items.length) {
        const i = at++;
        out[i] = await each(items[i]!);
      }
    }),
  );
  return out;
};

/** The model and reasoning a profile name of the workspace's meant when its writer ran. */
const PROFILES: Record<string, { model: string; reasoning: string }> = {
  opus: { model: "claude-opus-5-5", reasoning: "high" },
  "opus-high": { model: "claude-opus-5-5", reasoning: "high" },
  xhigh: { model: "claude-opus-5-5", reasoning: "xhigh" },
  "opus-xhigh": { model: "claude-opus-5-5", reasoning: "xhigh" },
  "claude-opus-5-5-xhigh": { model: "claude-opus-5-5", reasoning: "xhigh" },
  "claude-opus-5-5-high": { model: "claude-opus-5-5", reasoning: "high" },
  "claude-opus-5-5-medium": { model: "claude-opus-5-5", reasoning: "medium" },
  medium: { model: "claude-opus-5-5", reasoning: "medium" },
  fable: { model: "claude-fable-5-2", reasoning: "high" },
};

const PASSED = /\b(?:no blocking|nothing blocking|0 blocking|zero blocking|no findings|refuted|not blocking|approve[sd]?\b(?! with changes)|lgtm)/iu;
const BLOCKED =
  /^\W*blocking\b|\b(?:upheld,? blocking|changes? (?:requested|needed|required)|request(?:ing)? changes|(?:[1-9]\d*|one|two|three|four|five) blocking|blocking findings?:|do not merge|not ready to merge)/iu;

/** A finished review's verdict, read from the words it ended with (the hub keeps no other): pass, block, or undefined
 * when they say neither (a review cut off by an error). */
export const verdictOf = (tail: string): "pass" | "block" | undefined => {
  const words = tail.trim().replace(/^checking:[^\n]*\n+/iu, "").slice(0, 600);
  const blocked = BLOCKED.exec(words);
  const passed = PASSED.exec(words);
  if (blocked && (!passed || blocked.index < passed.index)) return "block";
  return passed ? "pass" : undefined;
};

const main = async () => {
  if (!inAgent()) throw new Error("run the freeze in a fleetd agent of the bot: it reads past orders through the agent's node");
  fs.mkdirSync(RAW, { recursive: true, mode: 0o700 });
  const found: Array<Case & { outcome: string }> = [];
  const skipped = new Map<string, number>();
  const skip = (why: string) => skipped.set(why, (skipped.get(why) ?? 0) + 1);

  for (const repo of ["fleetd", "fleetd-cloud"] as const) {
    ensureMirror(repo);
    const mirror = mirrorDir(repo);
    const prs = prsOf(repo);
    const landed = (p: Pr) => p.state === "MERGED" || (p.state === "CLOSED" && p.labels.some((l) => l.name === "merged"));
    // The commit each PR landed as on main: the train lands one commit per PR, its subject ending "(#<pr>)".
    const onMain = new Map<number, { sha: string; at: string }>();
    for (const line of git(mirror, "log", "--first-parent", "--format=%H %cI %s", "--since=2026-10-15", "main").split("\n")) {
      const m = /^(\w+) (\S+) .*\(#(\d+)\)$/u.exec(line);
      if (m) onMain.set(Number(m[3]), { sha: m[1]!, at: m[2]! });
    }
    const reverted = new Set<string>();
    for (const line of git(mirror, "log", "--format=%B%x00", "--grep=This reverts commit", "main").split("\0")) {
      for (const m of line.matchAll(/This reverts commit (\w{40})/gu)) reverted.add(m[1]!);
    }
    const brokeLater = new Map<number, Array<number>>();
    for (const p of prs) {
      for (const m of (p.body ?? "").matchAll(/Fixes a bug from:\s*((?:#\d+[,\s]*(?:and\s*)?)+)/giu)) {
        for (const n of m[1]!.matchAll(/#(\d+)/gu)) brokeLater.set(Number(n[1]), [...(brokeLater.get(Number(n[1])) ?? []), p.number]);
      }
    }
    // Writer tasks by their branch: `fleetd/T<n>-<slug>`, one PR landed each (a task that landed several is a stack:
    // left out; one whose earlier PR closed unmerged is kept, its landed PR the change).
    const byTask = new Map<string, Array<Pr>>();
    for (const p of prs) {
      const m = /^fleetd\/(T\d+)-/u.exec(p.headRefName);
      if (m) byTask.set(m[1]!, [...(byTask.get(m[1]!) ?? []), p]);
    }
    const candidates = [...byTask].flatMap(([id, list]) => {
      const merged = list.filter(landed);
      if (merged.length > 1) return skip("landed several PRs"), [];
      const pr = merged[0];
      if (pr === undefined) return skip("didn't merge"), [];
      if (!onMain.has(pr.number)) return skip("no commit on main"), [];
      return [{ id, pr }];
    });
    log(`${repo}: ${prs.length} PRs, ${candidates.length} merged writer PRs to read`);
    const tasks = await pool(candidates, 4, async (c) => ({ ...c, task: await taskOf(c.id) }));
    for (const { pr, task } of tasks) {
      if (task === null) {
        skip("another bot's task");
        continue;
      }
      if (task.kind !== "write" || !task.prompt || !task.base?.sha) {
        skip("not a writer with a brief and a base");
        continue;
      }
      if (task.prompt.length > 7_500) {
        skip("brief too long to spawn");
        continue;
      }
      const why = notReplayable(task.prompt);
      if (why !== undefined) {
        skip(`brief ${why}`);
        continue;
      }
      const profile = PROFILES[task.profile ?? "opus"];
      if (profile === undefined) {
        skip(`profile ${task.profile}`);
        continue;
      }
      if (!hasCommit(repo, task.base.sha)) {
        skip("base not on main");
        continue;
      }
      const landedAs = onMain.get(pr.number)!;
      const numstat = git(mirror, "show", "--format=", "--numstat", "--no-renames", landedAs.sha)
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
        .map(([a, d, f]) => ({ add: Number(a) || 0, del: Number(d) || 0, file: f! }));
      const lines = numstat.reduce((s, f) => s + f.add + f.del, 0);
      if (numstat.length === 0 || lines > 2_000 || numstat.length > 40) {
        skip("merged change too big or empty");
        continue;
      }
      if (areaOf(repo, numstat.map((f) => f.file)).endsWith(".github")) {
        skip("mostly changes CI, which no local check runs");
        continue;
      }
      const ws = task.workstreamId ? await workstreamOf(task.workstreamId) : [];
      const url = `https://github.com/${GITHUB[repo]}/pull/${pr.number}`;
      const verdicts = ws
        .filter((t) => t.kind === "review" && (t.pr === url || t.result?.prUrl === url) && t.state === "done")
        .map((t) => verdictOf(t.result?.tail ?? ""))
        .filter((v) => v !== undefined);
      const reviews = verdicts;
      const blocked = verdicts.filter((v) => v === "block");
      const diff = git(mirror, "show", "--format=", "--no-renames", landedAs.sha);
      const files = numstat.map((f) => f.file);
      const history: History = {
        pr: pr.number,
        merged: landedAs.sha,
        mergedAt: landedAs.at,
        diff: {
          files: numstat.length,
          additions: numstat.reduce((s, f) => s + f.add, 0),
          deletions: numstat.reduce((s, f) => s + f.del, 0),
          tests: files.filter(isTest),
          paths: files,
          sha256: createHash("sha256").update(diff).digest("hex"),
        },
        reviewRounds: reviews.length,
        blockedRounds: blocked.length,
        mergedClean: reviews.length <= 1 && blocked.length === 0,
        reverted: reverted.has(landedAs.sha),
        brokeLater: brokeLater.get(pr.number) ?? [],
        writerMinutes: task.startedAt && task.endedAt ? Math.round((Date.parse(task.endedAt) - Date.parse(task.startedAt)) / 60_000) : 0,
      };
      const outcome = history.reverted || history.brokeLater.length > 0 ? "broke" : history.mergedClean ? "clean" : "fixed";
      found.push({
        id: `${repo}#${pr.number}`,
        repo,
        title: scrub(task.title),
        brief: scrub(task.prompt),
        base: task.base.sha,
        paths: task.paths ?? [],
        ...profile,
        area: areaOf(repo, files),
        size: sizeOf(lines),
        history,
        outcome,
      });
    }
  }
  log(`replayable: ${found.length}; left out: ${[...skipped].map(([w, n]) => `${w} ${n}`).join(", ")}`);
  const cases = pick(found, SIZE, CLOUD);
  const set = { frozenAt: new Date().toISOString(), cases: cases.map(({ outcome: _, ...c }) => c) };
  saveCases(set);
  log(`froze ${set.cases.length} cases in ${path.join(BENCH_HOME, "cases.json")}`);
  const tally = (key: (c: (typeof cases)[number]) => string) =>
    [...cases.reduce((m, c) => m.set(key(c), (m.get(key(c)) ?? 0) + 1), new Map<string, number>())].map(([k, n]) => `${k} ${n}`).join(", ");
  log(`  repos: ${tally((c) => c.repo)}\n  sizes: ${tally((c) => c.size)}\n  outcomes: ${tally((c) => c.outcome)}\n  areas: ${tally((c) => c.area)}`);
  if (!opts["no-publish"]) {
    await nodeTool("artifact_publish", { name: CASES_REPORT, title: "The bench's cases (private)", format: "md", content: casesReport(set) });
    log(`published the ${CASES_REPORT} report`);
  }
};

/**
 * `size` cases in sample order, `cloud` of them fleetd-cloud's: each round takes one per outcome (merged clean, fixed
 * after a review, broke later) from each repo in turn, three fleetd's to one fleetd-cloud's, the next size and the
 * least taken area each time, so the first N of any N are a mix.
 */
const pick = <C extends Case & { outcome: string }>(all: ReadonlyArray<C>, size: number, cloud: number): Array<C> => {
  // A stable shuffle: the same history gives the same cases.
  const key = (c: C) => createHash("sha256").update(c.id).digest("hex");
  const left = all.toSorted((a, b) => key(a).localeCompare(key(b)));
  const out: Array<C> = [];
  const quota: Record<Repo, number> = { fleetd: size - Math.min(cloud, left.filter((c) => c.repo === "fleetd-cloud").length), "fleetd-cloud": cloud };
  const seenArea = new Map<string, number>();
  const sizes = ["s", "m", "l"] as const;
  let turn = 0;
  while (out.length < size && left.length > 0) {
    let took = false;
    for (const repo of ["fleetd", "fleetd", "fleetd", "fleetd-cloud"] as const) {
      for (const outcome of ["clean", "fixed", "broke"]) {
        if (out.length >= size || out.filter((c) => c.repo === repo).length >= quota[repo]) continue;
        const want = sizes[turn++ % sizes.length]!;
        const fits = left.filter((c) => c.repo === repo && c.outcome === outcome);
        const best = fits.toSorted((a, b) => Number(b.size === want) - Number(a.size === want) || (seenArea.get(a.area) ?? 0) - (seenArea.get(b.area) ?? 0))[0];
        if (best === undefined) continue;
        out.push(best);
        left.splice(left.indexOf(best), 1);
        seenArea.set(best.area, (seenArea.get(best.area) ?? 0) + 1);
        took = true;
      }
    }
    if (!took) break;
  }
  return out;
};

await main();
