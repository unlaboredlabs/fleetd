import { runUrl } from "fleetd/shared/git_host";
import { randomUUID } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { type CheckRun, jobOf, workflowRun } from "fleetd/hub/train/checks";
import { isRed, short } from "fleetd/hub/train/rules";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { ciState } from "fleetd/hub/train/main_ci";
import type { Tx } from "../area.ts";
import { supported } from "../github/unsupported.ts";
import { forEveryBot } from "../hidden.ts";
import { type Trigger, wakeLead } from "../leads/lead_wakes.ts";
import type { Pass } from "./fix_orders.ts";
import { mainCi } from "./main_ci.ts";
import { inTrain } from "./records.ts";
import { ON_ITS_WAY, RED_FIX_WAIT, redKey } from "./red_fix.ts";
import { failedTests } from "./reruns.ts";

const PERSISTENT_MS = 15 * 60_000;
type Names = { job?: number; tests: string[] };
type Due = { sha: string; check_name: string; job_id: string; run_id: string; push: boolean | null; names: Names | null };

function namesFailure(text: string, run: string, names: Names) {
  for (const [, id, job] of text.matchAll(/\b(\d+)(?:\/job\/(\d+))?\b/g)) {
    if (id === run && (!job || Number(job) === names.job)) return true;
  }
  return names.tests.some((name) => text.includes(name));
}

export async function settledRed(tx: Tx, repo: string, sha: string, check: CheckRun, now: number) {
  await tx`insert into train_main_red (repo, check_name, sha, since_ms, flaky_job)
    values (${repo}, ${check.name}, ${sha}, ${now}, ${check.id})
    on conflict (team_id, repo, check_name) do update set flaky_job = excluded.flaky_job
    where train_main_red.sha = excluded.sha`;
}

export async function observeRed(tx: Tx, pass: Pass, runs: CheckRun[]): Promise<Due[]> {
  const { repo, projectRef, service } = pass;
  const now = service.clock.now();
  const [, failing] = ciState(runs);
  const sha = runs.find((run) => run.head_sha)?.head_sha?.toLowerCase();
  const checks = runs.filter((run) => sha && run.head_sha?.toLowerCase() === sha && failing.includes(run.name) && run.name !== TRAIN_CONTEXT &&
    isRed(run) && run.conclusion !== "cancelled" && workflowRun(run) !== undefined);
  const failingNames = JSON.stringify(checks.map((run) => run.name));
  await tx`delete from train_main_red where repo = ${repo} and (sha <> ${sha ?? ""} or not (${failingNames}::text::jsonb ? check_name))`;
  if (!checks.length) return [];
  const drafts = await tx<{ workstream_id: string; text: string }[]>`with retried as (update train_fix_orders f set wake_request = null
    from workstreams w where f.repo = ${repo} and f.wake_request = '' and 'W' || w.n = f.workstream_id
      and ${failingNames}::text::jsonb ? f.check_name
      and exists (select 1 from train_fix_orders active where active.repo = f.repo and active.check_name = f.check_name
        and active.sha = ${sha!} and active.workstream_id = f.workstream_id)
      and w.machine_id = ${projectRef.machineId} and w.project_id = ${projectRef.projectId} and w.state = 'open' and not (w.data ? 'brief')
      and exists (select 1 from leads l where l.machine_id = w.machine_id and l.project_id = w.project_id)
    returning f.workstream_id, w.data -> 'source' ->> 'text' as text)
    select distinct workstream_id, text from retried`;
  for (const draft of drafts) await wakeLead(tx, service.clock, projectRef, { kind: "intent", workstreamId: draft.workstream_id, text: draft.text });
  for (const check of checks) {
    await tx`insert into train_main_red (repo, check_name, sha, since_ms, job_id, run_id)
      values (${repo}, ${check.name}, ${sha!}, ${now}, ${check.id}, ${workflowRun(check)!})
      on conflict (team_id, repo, check_name) do update set job_id = excluded.job_id, run_id = excluded.run_id,
        since_ms = case when train_main_red.job_id is null then train_main_red.since_ms else excluded.since_ms end,
        push = null, names = null, confirmed_ms = null, notice = null
      where train_main_red.job_id is distinct from excluded.job_id`;
  }
  return tx<Due[]>`select sha, check_name, job_id, run_id, push, names from train_main_red r
    where repo = ${repo} and since_ms <= ${now - PERSISTENT_MS} and push is not false and flaky_job is distinct from job_id
      and not exists (select 1 from train_watches w where w.repo = r.repo and w.sha = r.sha)
      and not exists (select 1 from train_fix_orders f join workstreams w on 'W' || w.n = f.workstream_id
        where f.repo = r.repo and f.check_name = r.check_name and (w.state = 'open' or (f.sha = r.sha and w.state = 'stopped')))`;
}

function testLeaf(name: string) {
  let leaf = name.replace(/\s+\(?[\d.]+m?s\)?$/, "");
  for (const sep of [" > ", " › ", "::"]) leaf = leaf.split(sep).at(-1) ?? leaf;
  if (/^Test\w*\//.test(leaf)) leaf = leaf.slice(0, leaf.indexOf("/"));
  return leaf.replace(/\[[^\]]*\]$/, "").trim();
}

export async function confirmRed(pass: Pass, base: string, due: Due[], runs: CheckRun[]) {
  const { service, team, repo, projectRef, write, after, deps } = pass;
  if ((await after.github.defaultBranch(service, team, repo)) !== base) return;
  const events = due.some((row) => row.push === null) ? await after.github.shaRunEvents(service, team, repo, due[0]!.sha, base) : [];
  let pulls: string[] | undefined;
  for (const row of due) {
    const event = events.find(([id]) => id === Number(row.run_id))?.[1];
    if (!row.push && event !== "push") {
      if (event) await write((tx) => tx`update train_main_red set push = false where repo = ${repo} and job_id = ${row.job_id}`);
      continue;
    }
    pulls ??= (await deps.github.openPulls(service, team, repo)).map((pull) => `${pull.title ?? ""}\n${pull.body ?? ""}`);
    const check = runs.find((run) => run.id === Number(row.job_id));
    const job = check && jobOf(check);
    const names: Names = row.names ?? { job, tests: [] };
    if (!row.names && job !== undefined) {
      try {
        const log = supported(await after.github.jobLog(service, team, repo, job), "read a job's log");
        names.tests = failedTests(log).map(testLeaf).filter((leaf) => [...leaf].length >= 8);
      } catch {}
    }
    const owned = pulls.some((text) => namesFailure(text, row.run_id, names));
    await write(async (tx) => {
      await tx`update train_main_red set push = true, names = ${JSON.stringify(names)}::text::jsonb,
        confirmed_ms = ${owned ? null : service.clock.now()} where repo = ${repo} and job_id = ${row.job_id}`;
      if (owned) return;
      const [candidate] = await tx`select 1 from train_main_red where repo = ${repo} and job_id = ${row.job_id}
        and notice is null and notified_request is null and exists (select 1 from leads where machine_id = ${projectRef.machineId} and project_id = ${projectRef.projectId})`;
      if (!candidate) return;
      const alert = (await current(tx, projectRef, repo)).find((item) => item.check_name === row.check_name);
      if (!alert) return;
      const notice = randomUUID();
      await tx`update train_main_red set notice = ${notice} where repo = ${repo} and job_id = ${row.job_id}`;
      await wakeLead(tx, service.clock, projectRef, { kind: "line", line: "train", fold: `main-red:${notice}`, text: line(alert) });
    });
  }
}

type Alert = { repo: string; base: string; sha: string; check_name: string; run_id: string; names: Names; notice: string | null; notified_request: string | null };

async function current(tx: Tx, owner: ProjectRef, repo?: string, request?: string): Promise<Alert[]> {
  const rows = await forEveryBot(tx, "a red main has its fix whosever bot works on it", () => tx<Alert[]>`select r.repo, c.base, r.sha, r.check_name, r.run_id, r.names, r.notice, r.notified_request from train_main_red r
    join train_main_ci c on c.repo = r.repo and c.sha = r.sha join trains t on t.repo = r.repo
    where t.machine_id = ${owner.machineId} and t.project_id = ${owner.projectId} and (${repo ?? null}::text is null or r.repo = ${repo ?? null})
      and c.state = 'red' and c.failing ? r.check_name and r.confirmed_ms >= c.read_ms and r.flaky_job is distinct from r.job_id
      and (r.notified_request = ${request ?? null} or not exists (select 1 from queued_writes q where q.client_request_id = r.notified_request and q.sent_ms is null))
      and not exists (select 1 from train_watches w where w.repo = r.repo and w.sha = r.sha)
      and not exists (select 1 from train_fix_orders f join workstreams w on 'W' || w.n = f.workstream_id
        where f.repo = r.repo and f.check_name = r.check_name and (w.state = 'open' or (f.sha = r.sha and w.state = 'stopped')))
    order by r.since_ms, r.repo, r.check_name`.execute());
  if (!rows.length) return [];
  const writers = await tx<{ words: string }[]>`select concat_ws(chr(10), a.data ->> 'title', a.data ->> 'prompt') as words
    from tasks a where a.machine_id = ${owner.machineId} and a.project_id = ${owner.projectId}
      and a.data ->> 'kind' = 'write' and a.state in ('queued', 'running', 'idle')
      and exists (select 1 from workstreams w where 'W' || w.n = a.workstream_id and w.state = 'open')`;
  const out: Alert[] = [];
  for (const row of rows) {
    if (writers.some(({ words }) => namesFailure(words, row.run_id, row.names))) continue;
    const ci = await mainCi(tx, row.repo);
    if (!ci) continue;
    const fixes = await tx<{ change_id: string; head: string }[]>`select change_id, head from train_waits where repo = ${row.repo} and kind = ${RED_FIX_WAIT}
      and state = ${redKey(ci)} and (red_checks is null or red_checks ? ${row.check_name})`;
    if (fixes.length && (await inTrain(tx, row.repo, ON_ITS_WAY)).some((change) => fixes.some((fix) => fix.change_id === change.changeId && fix.head === change.headSha))) continue;
    out.push(row);
  }
  return out;
}

const line = (row: Alert) => {
  const url = runUrl(row.repo, row.run_id);
  const link = url && row.names.job ? `${url}/job/${row.names.job}` : url;
  return `- ${row.repo}: \`${row.check_name.replace(/[\r\n`]/g, " ")}\` is still red on ${row.base} at ${short(row.sha)}.${link ? ` ${link}` : ""} No known fix. Check for an owner, then arrange a fix or report what's blocking it.`;
};

export async function mainRedLines(tx: Tx, owner: ProjectRef) {
  return (await current(tx, owner)).filter((row) => row.notified_request !== null).map(line);
}

export async function queuedRed(tx: Tx, run: string, request: string, message: string, redOnly: boolean) {
  const [owner] = await tx<ProjectRef[]>`select machine_id as "machineId", project_id as "projectId" from lead_run_inputs where run_id = ${run}`;
  const alerts = owner ? (await current(tx, owner, undefined, request)).filter((row) => row.notified_request !== null) : [];
  await tx`update train_main_red set notice = null, notified_request = null where notified_request = ${request}
    and (notice is null or not (${JSON.stringify(alerts.map((row) => row.notice))}::text::jsonb ? notice))`;
  if (redOnly && !alerts.some((row) => row.notified_request === request)) return message;
  return [message, ...alerts.map(line)].join("\n");
}

export const redNotice = (trigger: Trigger) => trigger.kind === "line" && trigger.line === "train" && trigger.fold?.startsWith("main-red:") ? trigger.fold.slice("main-red:".length) : undefined;

export async function validRedTriggers(tx: Tx, owner: ProjectRef, triggers: Trigger[], drop = false) {
  if (!triggers.some(redNotice)) return triggers;
  const alerts = drop ? [] : await current(tx, owner);
  const valid: Trigger[] = [];
  for (const trigger of triggers) {
    const notice = redNotice(trigger);
    if (!notice || alerts.some((row) => row.notice === notice && row.notified_request === null)) valid.push(trigger);
    else await tx`update train_main_red set notice = null where notice = ${notice} and notified_request is null`;
  }
  return valid;
}
