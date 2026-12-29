// Merges outside the train (the hub's hub/train/service.ts `checkMergedOutside`): a PR a person merged by hand, or
// another tool merged, into the repo's default branch or a base the train's Changes target, is reported once as
// `pr.merged_outside` (what the metrics area counts as a merge by hand), on its Change's project or the train's. The
// lead hears of it from the train only where the work area's landing scanner doesn't watch that base: where it does,
// its `work.landed` line tells the lead once, and the landing is that scanner's record (src/tasks/work/landings.ts),
// not a second one here. A direct push to the base is the scanner's alone, as on the hub: no PR, nothing for the train
// to report.
//
// What the hub keeps, and where it is here:
// - How far merged PRs were read: the train's own `watch_since_ms` (the hub's `watchPast`), moved past the newest merge
//   seen in the same transaction that reports them, so a pass on any instance reports each once, and one whose
//   instance died before it wrote reports nothing (the next pass reads them again). A train is made at the time of its
//   first Change, so a PR merged before the team's train existed is history, never reported.
// - When it last read them (`lastBypassCheck`, every BYPASS_EVERY_MS): its `github_reads` row (../github/told.ts), which
//   also says when a webhook told of a merge: with none told, they are read every five minutes, in case one was lost.
// - The bases the train guards (the hub's `bases`, added by `guardBase` each time it reads a Change's PR, in memory):
//   here the default branch and the base of every Change's PR, a `train_change_bases` row per Change, read by this
//   pass once per Change, BASES_PER_PASS at a time.
//   While a Change of the repo is still unread, the pass reports nothing and leaves the train's watch where it is, so a
//   merge into a base only that Change targets is still reported once it is read.
// - The scratch branches of the hub's batches (`<prefix>train/`): the train here makes none, and a task's branch
//   prefix is the default one (src/tasks/launch.ts), so `fleetd/train/` heads are left out as the hub leaves them.
import { prUrl, repoKeyOf } from "fleetd/shared/git_host";
import { trainLine } from "fleetd/hub/api/lead_lines";
import { isoMs, parseMs } from "fleetd/hub/store/time";
import { DEFAULT_BRANCH_PREFIX } from "fleetd/hub/tasks/render";
import { append, failure } from "../area.ts";
import { eventLine } from "../audit/events.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { watch as landingWatch } from "../tasks/work/store.ts";
import { listAgain, takeList } from "../github/told.ts";
import type { Pass } from "./fix_orders.ts";
import { GithubUnavailable } from "./host.ts";
import * as ci from "./main_ci.ts";
import { mergeOver } from "./person_chat.ts";
import * as records from "./records.ts";
import { warnHourly } from "./warn.ts";
import type { MergedBy } from "./watched.ts";

/** How often merged PRs are read for merges outside the train (the hub's default `bypassEveryMs`). */
const BYPASS_EVERY_MS = 60_000;
/** How many Changes' PRs a pass reads for the base they target. */
const BASES_PER_PASS = 20;

/**
 * Reads the base of up to BASES_PER_PASS of the repo's Changes not read yet, with no transaction open, and keeps it:
 * whether every Change of the repo has its base now. A PR GitHub refuses to show is kept with no base; one GitHub
 * doesn't answer for is read again at the next pass.
 */
async function readBases(p: Pass): Promise<boolean> {
  const { service, team, repo } = p;
  const unread = await p.write(async (tx) => {
    // A Change that is gone (its project removed) takes its row with it.
    await tx`delete from train_change_bases b where repo = ${repo} and not exists (select 1 from changes c where c.n = b.change_n)`;
    return await tx<{ n: string; pr_number: string }[]>`
      select n, pr_number from changes c where repo = ${repo} and not exists (select 1 from train_change_bases b where b.change_n = c.n)
      order by n desc limit ${BASES_PER_PASS + 1}`;
  });
  const read: [number, string][] = [];
  let missed = false;
  for (const c of unread.slice(0, BASES_PER_PASS)) {
    try {
      read.push([Number(c.n), (await p.deps.github.pull(service, team, repo, Number(c.pr_number))).base.ref]);
    } catch (error) {
      if (error instanceof GithubUnavailable) missed = true;
      else read.push([Number(c.n), ""]);
      warnHourly(service, `${team} train: the base of ${repo}#${c.pr_number} not read`, failure(error), `train: the base of ${repo}#${c.pr_number} not read: ${failure(error)}`);
    }
  }
  if (read.length > 0) {
    await p.write(async (tx) => {
      for (const [n, base] of read) await tx`insert into train_change_bases (change_n, repo, base) values (${n}, ${repo}, ${base}) on conflict do nothing`;
    });
  }
  return !missed && unread.length <= BASES_PER_PASS;
}

/** PRs merged without the train into the default branch or a base its Changes target: each reported once. */
export async function outsidePass(p: Pass): Promise<void> {
  const { service, team, repo } = p;
  const now = service.clock.now();
  const due = await p.write(async (tx) => {
    const r = await ci.row(tx, repo);
    if (!(await takeList(tx, repo, "merged", now, BYPASS_EVERY_MS))) return undefined;
    const train = await records.train(tx, repo);
    if (train && r.base !== null) return { since: train.watchSinceMs, def: r.base };
    await listAgain(tx, repo, "merged");
    return undefined;
  });
  if (!due) return;
  // Every Change's base first: until each is read, what merged waits for the next pass.
  const later = () => p.write((tx) => listAgain(tx, repo, "merged"));
  if (!(await readBases(p))) return void (await later());
  const failed = async (e: unknown) => {
    await later();
    warnHourly(service, `${team} train: merged PRs of ${repo}`, failure(e), `train: merged PRs of ${repo} not read: ${failure(e)}`);
  };
  let merged;
  try {
    merged = await p.after.github.mergedPulls(service, team, repo, due.since);
  } catch (e) {
    return failed(e);
  }
  const scratch = `${DEFAULT_BRANCH_PREFIX}train/`;
  const fresh = merged.filter((pr) => {
    const at = parseMs(pr.mergedAt);
    return at !== undefined && at > due.since;
  });
  if (fresh.length === 0) return;
  // Who merged each candidate, read with no transaction open; one GitHub can't say is reported without it.
  const candidates = await p.write(async (tx) => {
    const guarded = new Set((await tx<{ base: string }[]>`select distinct base from train_change_bases where repo = ${repo}`).map((r) => r.base));
    const out: { pr: (typeof fresh)[number]; change: Awaited<ReturnType<typeof records.latestFor>> }[] = [];
    for (const pr of fresh) {
      const change = await records.latestFor(tx, repo, pr.number);
      // Merged by the train, its Change about to say so: one in its own place in the line merges beside this pass.
      if (pr.head.startsWith(scratch) || change?.state === "merged" || change?.state === "merging") continue;
      if (pr.base !== due.def && !guarded.has(pr.base)) continue;
      out.push({ pr, change });
    }
    return out;
  });
  const by = new Map<number, MergedBy>();
  for (const { pr } of candidates) {
    try {
      const who = await p.after.github.mergedBy(service, team, repo, pr.number);
      if (who) by.set(pr.number, who);
    } catch {}
  }
  const newest = Math.max(due.since, ...fresh.map((pr) => parseMs(pr.mergedAt) ?? 0));
  await p.write(async (tx) => {
    // Another pass reported these meanwhile (its instance moved the train's watch past them): nothing twice.
    const train = await records.train(tx, repo);
    if (!train || train.watchSinceMs !== due.since) return;
    for (const { pr, change } of candidates) {
      // A Change merged meanwhile (the step finished it): the train's own merge, not one outside it.
      const now = await records.latestFor(tx, repo, pr.number);
      if (now?.state === "merged" || now?.state === "merging") continue;
      const owner = change?.projectRef ?? p.projectRef;
      const at = parseMs(pr.mergedAt) ?? due.since;
      const data: Record<string, unknown> = { repo, prNumber: pr.number, mergedAt: isoMs(at), head: pr.head, base: pr.base };
      if (pr.mergeSha !== undefined) data.mergedSha = pr.mergeSha.toLowerCase();
      const created = pr.createdAt !== undefined ? parseMs(pr.createdAt) : undefined;
      if (created !== undefined) data.prCreatedAt = isoMs(created);
      if (pr.authorBot !== undefined) data.authorKind = pr.authorBot ? "bot" : "human";
      const who = by.get(pr.number);
      if (who) {
        data.mergedByKind = who.type === "Bot" ? "bot" : "human";
        data.mergedBy = who.login;
      }
      if (change) data.changeId = change.changeId;
      const line = `${repo}#${pr.number} was merged into ${pr.base} without the merge train.`;
      const merged = { at: isoMs(service.clock.now()), type: "pr.merged_outside", machineId: owner.machineId, projectId: owner.projectId, summary: line, data };
      await append(tx, service.clock, merged);
      await eventLine(tx, service.clock, merged);
      await mergeOver(tx, service.clock, owner, pr.number, change?.prUrl ?? prUrl(repo, pr.number));
      // Where the landing scanner watches, its `work.landed` line tells the lead, once.
      if (!(await landingWatch(tx, { repoKey: repoKeyOf(repo), base: pr.base }))) await wakeLead(tx, service.clock, owner, trainLine(line));
    }
    await tx`update trains set watch_since_ms = greatest(watch_since_ms, ${newest}) where repo = ${repo}`;
  });
}
