import { TRAIN_CONTEXT } from "../../hub/train/text.ts";
import type { CheckRun } from "../../hub/train/checks.ts";
import { type HostChecks, UNSUPPORTED, type WorkflowRun } from "../../hub/train/host_types.ts";
import { cloneUrl, ownerOf, commitUrl } from "../../shared/git_host.ts";
import { type Api, type Row, HttpError, bool, date, ensure, key, name, nullable, number, oid, one, part, query, root, row, rows, string } from "./api.ts";
import { rules } from "./rules.ts";

// IDs in the combined list can be opaque. Use the reporting time for the
// train's ordering when the host gives one; never round an opaque ID.
function numeric(value: unknown) {
  const id = number(Number(name(value)));
  ensure(String(id) === value, "no ordered check ID");
  return id;
}
const timestamp = (at: unknown) => number(Date.parse(date(at)));

function state(r: Row, actions = false) {
  const status = actions ? one(r.status, "queued", "running", "completed", "waiting") : one(r.status, "queued", "in_progress", "completed");
  const conclusion =
    r.conclusion === null
      ? null
      : one(
          r.conclusion,
          "success",
          "neutral",
          "skipped",
          "failure",
          "error",
          "cancelled",
          "timed_out",
          "startup_failure",
          "action_required",
          "stale",
        );
  ensure((status === "completed") === (conclusion !== null));
  return { status: status === "running" ? "in_progress" : status, conclusion };
}

type Policy = Awaited<ReturnType<typeof rules>>;

// The combined list's reporter is display text. A pin needs the check's
// installation ID and the *current* installation of the pinned app.
export async function readChecks(api: Api, repo: string, sha: string, policy?: Policy) {
  const path = root(repo);
  const own = api.call.installation;
  const installs = new Map<string, string>();
  if (own) {
    name(own.actorId);
    installs.set(name(own.id), name(own.appId));
  }
  const pins = policy?.required;
  if (pins && [...pins.values()].some((set) => [...set].some((id) => id && id !== own?.appId))) {
    // Listing installations requires org administration. A scoped token can
    // still prove its own checks and read results unrelated to the foreign pin.
    const active = await api.items(`/api/orgs/${part(ownerOf(repo))}/installations`).catch((error) => {
      if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return [];
      throw error;
    });
    for (const i of active) {
      if (i.pausedAt === null && i.uninstalledAt === null && i.suspendedAt === null) installs.set(name(i.id), name(i.appId));
    }
  }
  const knownApps = new Set(installs.values());
  const runs: CheckRun[] = [];
  const matched = new Map<string, Set<string | undefined>>();
  const unstarted = new Map<string, Row>();
  let total: number | undefined;
  const checks = await api.items(`${path}/commits/${oid(sha)}/checks`, (page) => {
    ensure(page.commitOid === sha);
    const summary = row(page.summary);
    one(summary.state, "none", "pending", "success", "failure");
    const count = number(summary.total, 0);
    ensure(total === undefined || total === count, "check list changed during pagination");
    total = count;
    for (const run of rows(page.unstarted)) unstarted.set(name(run.id), run);
  });
  ensure(total === checks.length || total === checks.length + unstarted.size, "incomplete check list");
  const seen = new Set<string>();
  const ids = new Set<string>();
  let statuses: Row[] | undefined;
  const native = new Map<string, Row>();
  const repoUrl = cloneUrl(key(repo)).toLowerCase();
  const runsPath = "/actions/runs/";
  for (const c of checks) {
    const title = name(c.name);
    const provider = one(c.provider, "external", "github", "gitcafe", "buildkite");
    const id = name(c.id);
    ensure(!ids.has(id), "duplicate check in paged results");
    ids.add(id);
    const result = state(c);
    const need = pins?.get(title);
    if (need && [...need].some((appId) => appId && !knownApps.has(appId))) continue;
    let app: string | undefined;
    let self = false,
      ours = false;
    let order: number | undefined;
    let started: string | undefined;
    let jobId: string | undefined;
    // Native checks can omit runId. The URL only locates a candidate;
    // never follow it or accept a result on its authority.
    const url = nullable(c.detailsUrl);
    const linked =
      provider === "gitcafe" && url?.slice(0, repoUrl.length).toLowerCase() === repoUrl && url.startsWith(runsPath, repoUrl.length)
        ? url.slice(repoUrl.length + runsPath.length)
        : undefined;
    const runId = nullable(c.runId) ?? (linked && /^actwfrun_[a-zA-Z0-9_-]+$/.test(linked) ? linked : undefined);
    if (provider === "external" || (provider === "gitcafe" && !runId)) {
      ensure(own, "missing installation identity");
      // A status has no check-run detail. Use the status metadata only
      // to verify its creator. Never add results outside the combined list.
      const answer = await api.call("GET", path + "/check-runs/" + part(id));
      if (answer.status === 404) {
        if (need && !need.has(undefined)) continue;
        if (!statuses) {
          const meta = await api.get(path + "/commits/" + sha + "/status");
          ensure(meta.truncated === false);
          statuses = rows(meta.statuses);
        }
        const status = statuses.find((s) => s.id === id && s.context === title);
        ensure(status && (status.state === result.conclusion || (status.state === "pending" && result.status !== "completed")));
        self = name(status.creatorId) === own.actorId;
        order = timestamp(status.updatedAt);
      } else {
        ensure(answer.status === 200);
        const d = row(answer.body);
        ensure(d.id === id && d.headOid === sha && d.name === title && d.status === c.status && d.conclusion === c.conclusion);
        const installation = nullable(d.installationId);
        app = installation ? installs.get(installation) : undefined;
        ours = installation === own.id;
        self = ours || name(d.reporterId) === own.actorId;
        order = timestamp(d.reportedAt);
      }
    }
    const unpinned = title === TRAIN_CONTEXT ? ours : !self;
    if (need) {
      const match = matched.get(title) ?? new Set();
      matched.set(title, match);
      if (app && need.has(app)) match.add(app);
      if (unpinned && need.has(undefined)) match.add(undefined);
      if (!(app && need.has(app)) && !(unpinned && need.has(undefined))) continue;
    } else if (!unpinned) continue;
    if (runId) seen.add(runId);
    if (provider === "gitcafe" && runId) {
      const detail = native.get(runId) ?? (await api.get(path + "/actions/runs/" + part(runId)));
      native.set(runId, detail);
      const action = row(detail.run);
      ensure(action.id === runId && action.headOid === sha, "unidentified Actions check");
      started = date(action.createdAt);
      order = run(action).id;
      const jobs = rows(detail.jobs);
      const workflow = name(action.workflowName);
      const matching = jobs.filter((j) => title === `${workflow} / ${name(j.name)}` || (c.runId !== null && j.name === title));
      const job = title === workflow ? undefined : matching.length === 1 ? matching[0] : matching.find((j) => j.id === id);
      const source = title === workflow ? action : job;
      ensure(source, "unidentified Actions job");
      const verified = state(source, true);
      ensure(verified.status === result.status && verified.conclusion === result.conclusion, "Actions check changed");
      if (job) jobId = name(job.id);
    }
    runs.push({
      id: order ?? numeric(id),
      name: title,
      ...result,
      html_url: url,
      head_sha: sha,
      started_at: started,
      ...(started && { run_id: order, job_id: jobId }),
    });
  }
  for (const [id, r] of unstarted) {
    if (seen.has(id) || (pins?.get(name(r.name)) && !pins.get(name(r.name))!.has(undefined))) continue;
    const result = state(r);
    // A workflow that hasn't produced jobs can hold or fail the head, never satisfy a required job.
    if (!["success", "neutral", "skipped"].includes(result.conclusion ?? ""))
      runs.push({ id: numeric(id), name: name(r.name), ...result, head_sha: sha });
  }
  // With two separate pins for the same context, seeing just one isn't enough.
  return runs.filter((r) => !pins?.has(r.name) || matched.get(r.name)?.size === pins.get(r.name)!.size);
}

// GitCafe counts failures from *any* matching reporter, even beside a newer pass.
function standing(all: CheckRun[]) {
  const worst = new Map<string, CheckRun>();
  const rank = (r: CheckRun) => (r.status !== "completed" ? 1 : ["success", "skipped", "neutral"].includes(r.conclusion ?? "") ? 0 : 2);
  for (const r of all) {
    const old = worst.get(r.name);
    if (!old || rank(r) > rank(old) || (rank(r) === rank(old) && r.id > old.id)) worst.set(r.name, r);
  }
  return [...worst.values()];
}

function run(r: Row) {
  const event = one(r.event, "pull_request", "push", "workflow_dispatch");
  ensure(name(r.id).startsWith("actwfrun_"), "not a GitCafe Actions run");
  const path = name(r.workflowPath);
  // Only for grouping runs of the same workflow, never for ordering or writes.
  const workflow_id = Number(BigInt(Bun.hash(path)) & 0x1fffffffffffffn);
  return {
    id: timestamp(r.createdAt),
    workflow_id,
    event,
    path,
    name: name(r.workflowName),
    head_sha: oid(r.headOid),
    head_branch: name(r.ref).replace(/^refs\/heads\//, ""),
    ...state(r, true),
  };
}
export function checkApi(api: Api) {
  const all = async (repo: string, sha: string, base?: string) => readChecks(api, repo, sha, base ? await rules(api, repo, base) : undefined);
  const runs = async (repo: string, sha: string) => {
    const items = await api.items(query(root(repo) + "/actions/runs", { commit: oid(sha) }));
    return items.map((r) => {
      ensure(r.headOid === sha);
      return run(r);
    });
  };
  // A run's timestamp survives restarts. Resolve against the host before
  // acting; same-millisecond collisions are ambiguous and cannot be rerun.
  async function runId(repo: string, id: number) {
    let found: string | undefined;
    for await (const page of api.pages(root(repo) + "/actions/runs")) {
      for (const r of rows(page.items)) {
        const at = timestamp(r.createdAt);
        if (at < id && found) return found;
        if (at !== id) continue;
        ensure(!found && name(r.id).startsWith("actwfrun_"), "ambiguous Actions run");
        found = name(r.id);
      }
    }
    return name(found);
  }
  async function workflow(repo: string, id: number) {
    const raw = await runId(repo, id);
    const d = await api.get(root(repo) + "/actions/runs/" + part(raw));
    ensure(row(d.run).id === raw);
    const r = run(row(d.run));
    ensure(r.id === id);
    return { r, jobs: rows(d.jobs) };
  }
  return {
    allCheckRuns: all,
    async checkRuns(repo, sha, base) {
      return standing(await all(repo, sha, base));
    },
    async checkAttempts(repo, sha, title) {
      return (await all(repo, sha)).filter((r) => r.name === title);
    },
    // /checks already lists commit statuses. There is no separate status feed for the train.
    async statuses() {
      return [];
    },
    shaRuns: runs,
    async shaRunEvents(repo, sha) {
      return (await runs(repo, sha)).map((r) => [r.id, r.event]);
    },
    async scheduledRuns() {
      return UNSUPPORTED;
    },
    async workflowRun(repo, id): Promise<WorkflowRun> {
      const { r } = await workflow(repo, id);
      // The workflow path identifies a workflow. GitCafe exposes neither a numerical
      // workflow ID nor a run permalink. Use the commit link for the run's checks.
      return { ...r, html_url: commitUrl(key(repo), r.head_sha) };
    },
    async runJobs(repo, id) {
      return (await workflow(repo, id)).jobs.map((j) => ({ id: name(j.id), name: name(j.name), conclusion: state(j, true).conclusion }));
    },
    async jobLog(repo: string, id: number | string) {
      const job = typeof id === "string" ? part(id) : number(id);
      let after = 0,
        log = "";
      for (;;) {
        const page = await api.get(query(root(repo) + "/actions/jobs/" + job + "/logs", { after: String(after) }));
        ensure(page.truncation === null && (after > 0 || page.earlier === false), "incomplete job log");
        let last = after;
        for (const chunk of rows(page.chunks)) {
          last = number(chunk.sequence, last + 1);
          log += string(chunk.text);
        }
        if (!bool(page.more)) return log;
        after = number(page.resumeFrom, after + 1);
      }
    },
    async rerunJob() {
      return UNSUPPORTED;
    },
    async rerunFailedJobs() {
      return UNSUPPORTED;
    },
    async rerunRun(repo, id) {
      const raw = await runId(repo, id);
      const response = await api.request("POST", root(repo) + "/actions/runs/" + part(raw) + "/rerun");
      const next = row(response.run);
      ensure(next.rerunOf === raw && run(next).id > id);
    },
    async cancelRun() {
      return UNSUPPORTED;
    },
    async postTrainStatus(repo, sha, description) {
      ensure(api.call.installation, "missing installation identity");
      const key = "fleetd-train";
      const result = await api.call("PUT", root(repo) + "/commits/" + oid(sha) + "/check-runs/" + key, {
        name: TRAIN_CONTEXT,
        status: "completed",
        conclusion: "success",
        reportedAt: new Date().toISOString(),
        output: { summary: description },
      });
      ensure(result.status === 200 || result.status === 201);
      const body = row(result.body);
      one(body.outcome, "created", "updated", "unchanged");
      const c = row(body.checkRun);
      ensure(c.key === key && c.name === TRAIN_CONTEXT && c.headOid === sha && c.status === "completed" && c.conclusion === "success");
      ensure(api.call.installation && c.installationId === api.call.installation.id);
    },
  } satisfies HostChecks;
}
