import { runUrl } from "../../shared/git_host.ts";
import type { ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import type { TrainArea } from "./index.ts";
import { type CheckRun, workflowRun } from "./checks.ts";
import type { OpenPull } from "./github.ts";
import { hostApi } from "./host_api.ts";
import { fixesRed, ON_ITS_WAY, readFixes } from "./red_fix.ts";
import { isRed, oneLine, short } from "./rules.ts";
import { GITHUB_STALE_MS } from "./seams.ts";
import type { Train } from "./service.ts";
import { TRAIN_CONTEXT } from "./text.ts";
import { fixNames } from "./watch.ts";

const PERSIST_MS = 15 * 60_000;
type Stretch = { check_name: string; since_ms: number; flaky_job: number | null; notified_request: string | null };
export type RedNotice = { repo: string; sha: string; name: string; since: number; key: string; text: string; names: string[] };

export class MainRed {
  private readonly confirmed = new Map<string, RedNotice[]>();
  private readonly names = new Map<string, Map<number, string[]>>();

  constructor(private readonly train: Train) {}

  flaky(repo: string, sha: string, check: CheckRun): void {
    this.train.records.db.conn.query(`INSERT INTO train_main_red (repo, check_name, sha, since_ms, flaky_job) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(repo, check_name) DO UPDATE SET flaky_job = excluded.flaky_job WHERE sha = excluded.sha`)
      .run(repo, check.name, sha, this.train.nowMs(), check.id);
  }

  private owned(repo: string, sha: string, name: string): boolean {
    const { records, host } = this.train;
    const exact = records.fixOrderAt(repo, name, sha);
    const existing = exact && host.workstream(exact);
    if (existing && (existing.open || existing.stopped)) return true;
    const order = records.fixOrder(repo, name)?.order;
    if (order && host.workstream(order)?.open) return true;
    return records.inTrain(repo, ON_ITS_WAY).some((change) => {
      const revert = records.revertIn(repo, change.prNumber);
      return (revert?.redSha === sha && revert.check === name) || fixesRed(this.train, change, [name]);
    });
  }

  forLead(owner: ProjectRef): RedNotice[] {
    const notices: RedNotice[] = [];
    for (const [repo, current] of this.confirmed) {
      const bound = this.train.records.train(repo)?.projectRef;
      if (bound?.machineId !== owner.machineId || bound.projectId !== owner.projectId) continue;
      const ci = this.train.mainCi(repo);
      if (!ci || ci.state !== "red" || this.train.nowMs() - ci.asOfMs >= GITHUB_STALE_MS) continue;
      if (this.train.records.watches(repo).some((watch) => watch.sha === ci.sha)) continue;
      const tasks = this.train.host.tasksUnderWay?.(owner) ?? [];
      for (const notice of current) {
        if (tasks.some((task) => notice.names.some((name) => task.text.includes(name)))) continue;
        if (!this.owned(repo, notice.sha, notice.name)) notices.push(notice);
      }
    }
    return notices;
  }

  async observe(repo: string, base: string, sha: string, runs: CheckRun[], pushes: Set<number> | undefined): Promise<void> {
    this.confirmed.delete(repo);
    const train = this.train;
    const { db } = train.records;
    const ci = train.mainCi(repo);
    if (!ci || !sha || (ci.state === "red" && !pushes)) return;
    const now = train.nowMs();
    const checks = runs.filter((check) => {
      const run = workflowRun(check);
      return check.head_sha?.toLowerCase() === sha && ci.failing.includes(check.name) && check.name !== TRAIN_CONTEXT &&
        isRed(check) && check.conclusion !== "cancelled" && run !== undefined && pushes?.has(run);
    });
    const resolved = runs.filter((check) => check.status === "completed" && (!isRed(check) || check.conclusion === "cancelled")).map((check) => check.name);
    db.conn.query("DELETE FROM train_main_red WHERE repo = ? AND (sha <> ? OR ? = 'green' OR check_name IN (SELECT value FROM json_each(?)))")
      .run(repo, sha, ci.state, JSON.stringify(resolved));
    if (!checks.length) {
      this.names.delete(repo);
      return;
    }
    const start = db.conn.query("INSERT OR IGNORE INTO train_main_red (repo, check_name, sha, since_ms) VALUES (?, ?, ?, ?)");
    for (const check of checks) start.run(repo, check.name, sha, now);
    if (train.records.watches(repo).some((watch) => watch.sha === sha && watch.base === base)) return;
    const due = db.all<Stretch>("SELECT * FROM train_main_red WHERE repo = ? AND sha = ? AND since_ms <= ?", [repo, sha, now - PERSIST_MS]);
    if (!due.length) return;
    const bound = train.records.train(repo)?.projectRef;
    if (!bound) return;
    const projectRef = train.trainProject(repo, bound);
    if (!train.host.projectRoot(projectRef) || train.host.projectArchived?.(projectRef)) return;
    await readFixes(train, repo);
    const previous = this.names.get(repo);
    const cache = new Map<number, string[]>();
    this.names.set(repo, cache);
    const tasks = train.host.tasksUnderWay?.(projectRef) ?? [];
    let pulls: OpenPull[] | undefined;
    const notices: RedNotice[] = [];
    for (const row of due) {
      const name = row.check_name;
      const check = checks.find((candidate) => candidate.name === name);
      if (!check || row.flaky_job === check.id || this.owned(repo, sha, name)) continue;
      const names = previous?.get(check.id) ?? await fixNames(train, repo, check);
      cache.set(check.id, names);
      if (tasks.some((task) => names.some((part) => task.text.includes(part)))) continue;
      pulls ??= await hostApi(train, repo).openPulls(repo);
      if (pulls.some((pull) => names.some((part) => `${pull.title}\n${pull.body}`.includes(part)))) continue;
      const since = row.since_ms;
      const key = JSON.stringify([repo, sha, name, since]);
      const text = `- ${repo}@${short(sha)}: \`${oneLine(name).slice(0, 120)}\` is still red on ${base}, no fix under way. ` +
        `${runUrl(repo, workflowRun(check)!)} — check for an existing fix and arrange one if still needed. If blocked, say why.`;
      notices.push({ repo, sha, name, since, key, text, names });
    }
    if (!notices.length || train.mainCi(repo) !== ci) return;
    if (await hostApi(train, repo).defaultBranch(repo) !== base || await hostApi(train, repo).branchSha(repo, base) !== sha) return;
    this.confirmed.set(repo, notices);
    for (const notice of notices) {
      if (due.some((row) => row.check_name === notice.name && row.notified_request === null)) {
        await train.host.wakeLead(projectRef, notice.text, undefined, undefined, notice.key);
      }
    }
  }
}

export function redNotices(hub: Hub, owner: ProjectRef): RedNotice[] {
  return hub.peek<TrainArea>("merge_train")?.train.mainRed.forLead(owner) ?? [];
}

export function redPending(hub: Hub, owner: ProjectRef, key: string): RedNotice | undefined {
  const notice = redNotices(hub, owner).find((candidate) => candidate.key === key);
  if (!notice) return undefined;
  const pending = hub.db.conn.query(`SELECT 1 FROM train_main_red WHERE repo = ? AND sha = ? AND check_name = ?
    AND since_ms = ? AND notified_request IS NULL`).get(notice.repo, notice.sha, notice.name, notice.since);
  return pending ? notice : undefined;
}

export function redTaken(hub: Hub, notices: RedNotice[], request?: string): void {
  for (const { repo, sha, name, since } of notices) {
    hub.db.conn.query(`UPDATE train_main_red SET notified_request = ? WHERE repo = ? AND sha = ? AND check_name = ?
      AND since_ms = ? AND notified_request IS NULL`).run(request ?? "", repo, sha, name, since);
  }
}

export function redExpired(hub: Hub, request: string): void {
  hub.db.conn.query("UPDATE train_main_red SET notified_request = NULL WHERE notified_request = ?").run(request);
}

export class RedDeferred extends Error {}

export function withoutRed(hub: Hub): Map<string, () => string> {
  return hub.area("main_red_queue_fallbacks", () => new Map<string, () => string>());
}
