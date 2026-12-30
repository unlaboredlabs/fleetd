// A GitHub draft of a change that still lands in fleetd. Keep its number even
// after it closes so neither discovery nor a pasted URL can enqueue it again.
import { randomUUID } from "node:crypto";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, isOwn, prUrl } from "fleetd/shared/git_host";
import { addJob, outsideJob, type Call, type Service, type Tx } from "../area.ts";
import { GithubError } from "../github/index.ts";
import { supported } from "../github/unsupported.ts";
import type { Action } from "./actions.ts";
import type { Pull, TrainGithub } from "./host.ts";
import { take } from "./lease.ts";
import { actionKey } from "./locks.ts";
import { remember } from "./history.ts";
import { emit } from "./note.ts";
import * as own from "./own.ts";
import * as records from "./records.ts";

const marker = (id: string) => `<!-- fleetd-draft:${id} -->`;
export const CLOSE_DRAFT = "train.close_draft";

async function event(tx: Tx, service: Service, repo: string, number: number, hostPr: number, closed: boolean) {
  const project = (await records.latestFor(tx, repo, number))?.projectRef ?? (await records.train(tx, repo))?.projectRef;
  if (project) await emit(tx, service.clock, project, "change.host_pr", `${changeLabel(number)} · ${closed ? "Closed" : "Opened"} #${hostPr}`, {
    repo, prNumber: number, hostPr: { number: hostPr, url: prUrl(repo, hostPr) }, closed,
  });
}

// Called with the change row locked. Landing may already have queued the close
// while the request was in flight. A marker alone doesn't prove there's a job.
async function ensureClose(tx: Tx, repo: string, number: number, snapshot: string) {
  const data = { repo, number, snapshot };
  const [job] = await tx`select 1 from jobs where kind = ${CLOSE_DRAFT}
    and (data = ${{ repo, number }}::jsonb or data = ${data}::jsonb) limit 1`;
  if (!job) await addJob(tx, CLOSE_DRAFT, data);
}

async function link(tx: Tx, service: Service, change: own.OwnChange, hostPr: number) {
  const { repo, number } = change;
  const [linked] = await tx`update own_changes set host_pr = ${hostPr}
    where repo = ${repo} and number = ${number} and host_pr is null and host_marker = ${change.hostMarker!} returning landed_sha`;
  if (linked) await event(tx, service, repo, number, hostPr, false);
  if (linked?.landed_sha) await ensureClose(tx, repo, number, change.hostMarker!);
}

// GitHub needs two named refs. After landing, the writer's branch may belong to a newer
// change and the base already contains this commit, so pin both ends of the original diff.
function branches(change: own.OwnChange, id: string) {
  const prefix = `fleetd/scratch/draft-${id}`;
  return change.landedSha ? { branch: `${prefix}/head`, base: `${prefix}/base` } : change;
}

async function snapshot(host: TrainGithub, service: Service, team: string, change: own.OwnChange, id: string, action: "create" | "drop") {
  const { repo, landedSha, landing } = change;
  if (!landedSha) return;
  const { branch, base } = branches(change, id);
  const args = [service, team, repo] as const;
  const parent = landing?.sha === landedSha || landing?.tip === landedSha ? landing.base : (await host.commit(...args, landedSha)).parents[0];
  if (!parent) throw new ToolError("failed", "The landed commit has no parent to compare.");
  for (const [name, sha] of [[branch, landedSha], [base, parent]] as const) {
    if (action === "drop") {
      await host.deleteBranch(...args, name, sha);
      continue;
    }
    try {
      supported(await host.createBranch(...args, name, sha), "create a temporary branch");
    } catch (error) {
      // A retry can find one or both refs already created. Never repoint a moved ref.
      if (!(error instanceof GithubError && error.status === 422 && await host.branchSha(...args, name) === sha)) throw error;
    }
  }
}

/** Match a pending creation only on its expected refs in this repository. A fork copying the body is unrelated. */
export async function pendingDraft(tx: Tx, service: Service, repo: string, pull: Pull) {
  const id = /<!-- fleetd-draft:([0-9a-f-]{36}) -->/.exec(pull.body ?? "")?.[1];
  if (!id || isOwn(pull.number) || pull.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()) return;
  const change = await own.pendingHostPr(tx, repo, id);
  if (!change) return;
  if (!matches(change, id, pull)) return;
  await link(tx, service, change, pull.number);
  return change.number;
}

function matches(change: own.OwnChange, id: string, pull: Pull) {
  if (pull.head.ref === change.branch && pull.base.ref === change.base) return true;
  const { branch, base } = branches(change, id);
  return pull.head.ref === branch && pull.base.ref === base && pull.head.sha === change.landedSha;
}

/** A retry after losing the create response finds the same PR, including if somebody has since closed it. */
export async function recoverDraft(host: TrainGithub, service: Service, team: string, change: own.OwnChange) {
  const { repo, hostMarker } = change;
  if (!hostMarker || change.hostPr) return change;
  const { branch } = branches(change, hostMarker);
  // The request may have started on the writer's branch just before landing.
  let found: Pull | undefined;
  for (const ref of new Set([branch, change.branch])) {
    const pulls = await host.pullsFrom(service, team, repo, ref);
    found = pulls.find((p) => !isOwn(p.number) && p.head.repo?.full_name.toLowerCase() === repo
      && p.body?.includes(marker(hostMarker)) && matches(change, hostMarker, p));
    if (found) break;
  }
  return service.db.transaction(team, async (tx) => {
    if (found) await link(tx, service, change, found.number);
    return (await own.get(tx, repo, change.number))!;
  });
}

export async function draftLink(host: TrainGithub, { service, team }: Omit<Call, "tx">, { repo, number }: Action) {
  if (!isOwn(number)) return { url: prUrl(repo, number) };
  const row = await service.db.transaction(team, (tx) => own.get(tx, repo, number));
  if (!row) throw new ToolError("not_found", `No change ${changeLabel(number)} in ${repo}.`);
  const change = await recoverDraft(host, service, team, row);
  if (change.hostPr) return { url: prUrl(repo, change.hostPr) };
  if (change.closedMs !== undefined && !change.landedSha) throw new ToolError("invalid", "This change was withdrawn. Its branch is still there.");
  return createDraft(host, service, team, change);
}

async function createDraft(host: TrainGithub, service: Service, team: string, change: own.OwnChange) {
  const { repo, number } = change;
  const id = change.hostMarker ?? randomUUID();
  await service.db.transaction(team, async (tx) => {
    const [opened] = await tx`update own_changes set host_marker = ${id} where repo = ${repo} and number = ${number}
      and host_pr is null and (host_marker is null or host_marker = ${id}) returning landed_sha`;
    if (!opened) throw new ToolError("invalid", "This change is being updated.");
    // Landed changes have no more train reads to recover a lost create response.
    if (opened.landed_sha) {
      if (!change.landedSha) change = (await own.get(tx, repo, number))!;
      await ensureClose(tx, repo, number, id);
    }
  });
  const status = change.landedSha ? `Landed as ${change.landedSha}.` : "It will merge in fleetd.";
  const body = `This draft follows ${changeLabel(number)}. ${status}\n\n${marker(id)}\n\n${change.body}`;
  const { branch, base } = branches(change, id);
  let made: number;
  try {
    await snapshot(host, service, team, change, id, "create");
    made = await host.openPull(service, team, repo, branch, base, change.title, body, true);
  } catch (error) {
    // A definite refusal didn't create a draft. An uncertain request is reconciled on the next look.
    if (error instanceof GithubError && error.status && error.status < 500) {
      // The first request could have succeeded just before GitHub refused a duplicate.
      if (change.hostMarker) {
        const recovered = await recoverDraft(host, service, team, change);
        if (recovered.hostPr) return { url: prUrl(repo, recovered.hostPr) };
      }
      await snapshot(host, service, team, change, id, "drop");
      await service.db.transaction(team, async (tx) => {
        await tx`update own_changes set host_marker = null where repo = ${repo} and number = ${number} and host_marker = ${id} and host_pr is null`;
      });
    }
    throw error;
  }
  await service.db.transaction(team, (tx) => link(tx, service, { ...change, hostMarker: id }, made));
  return { url: prUrl(repo, made) };
}

/** A manual close holds once. A person can then release it in fleetd even while the draft stays closed. */
export async function syncDraft(host: TrainGithub, service: Service, team: string, row: own.OwnChange) {
  // After landing, wait for the opener's lease before deciding whether a snapshot is needed.
  const change = row.landedSha ? row : await recoverDraft(host, service, team, row);
  const { repo, number, hostPr } = change;
  if (!hostPr) {
    // The service may have died after storing the marker but before sending the
    // request. Finish that write on the next train read, outside the page's lease.
    if (!change.hostMarker || (change.closedMs !== undefined && !change.landedSha)) return change;
    const lease = await service.db.transaction(team, (tx) => take(tx, service, team, actionKey(repo, number)));
    if (!lease) return change;
    lease.start();
    try {
      const current = await service.db.transaction(team, (tx) => own.get(tx, repo, number));
      if (!current || current.hostMarker !== change.hostMarker || current.hostPr || (current.closedMs !== undefined && !current.landedSha)) return current ?? change;
      if (current.landedSha) {
        const found = await recoverDraft(host, service, team, current);
        if (found.hostPr) return found;
      }
      await createDraft(host, service, team, current);
      return (await service.db.transaction(team, (tx) => own.get(tx, repo, number)))!;
    } finally {
      await lease.release();
    }
  }
  const pull = await host.pull(service, team, repo, hostPr);
  const closed = pull.state === "closed";
  const hold = !!pull.labels?.some((l) => l.name.toLowerCase() === "hold");
  if ((!pull.merged || pull.base.ref !== change.base) && closed === !!change.hostClosed && hold === !!change.hostHold) return change;
  return service.db.transaction(team, async (tx) => {
    const [was] = await tx`select host_closed, landed_sha, base from own_changes where repo = ${repo} and number = ${number} for update`;
    if (was && !was.landed_sha) {
      await tx`update own_changes set host_closed = ${closed}, host_hold = ${hold} where repo = ${repo} and number = ${number}`;
      if (pull.merged && (!was.host_closed || pull.base.ref === was.base)) {
        // GitHub merged the writer's actual head. It supersedes our prepared commit.
        await tx`update own_changes set tip = ${pull.head.sha}, landing_sha = null, landing_base = null
          where repo = ${repo} and number = ${number}`;
      }
      if (pull.merged && pull.base.ref === was.base) {
        if (!pull.merge_commit_sha) throw new Error(`Waiting for the merge commit of ${repo}#${hostPr}`);
        if (pull.merged_by) {
          const { login, type } = pull.merged_by;
          await tx`update own_changes set host_merged_by = ${{ login, type }}::jsonb where repo = ${repo} and number = ${number}`;
        }
        await own.landed(tx, repo, number, pull.merge_commit_sha, pull.merged_at ? Date.parse(pull.merged_at) : service.clock.now());
      } else if (closed && !was.host_closed) {
        await own.label(tx, repo, number, "hold", true);
        const why = pull.merged ? `#${hostPr} merged into ${pull.base.ref} instead of ${was.base}` : `#${hostPr} was closed on GitHub`;
        await remember(tx, repo, number, { what: "held", at: new Date(service.clock.now()).toISOString(), text: why, why });
      }
      if (closed !== was.host_closed) await event(tx, service, repo, number, hostPr, closed);
    }
    return (await own.get(tx, repo, number))!;
  });
}

// Queued at landing, or before creating a snapshot of an already landed change.
export const closeDraft = (host: TrainGithub) => outsideJob(async ({ service, team }, job) => {
  const { repo, number, snapshot: requested } = job.data as { repo: string; number: number; snapshot?: string };
  let change = await service.db.transaction(team, (tx) => own.get(tx, repo, number));
  const id = requested ?? change?.hostMarker;
  if (id && change?.hostMarker !== id) return;
  if (id && change && !change.hostPr) {
    change = await syncDraft(host, service, team, change);
    if (change.hostMarker !== id) return;
    if (!change.hostPr) throw new Error("Waiting for the draft to open");
  }
  if (!change?.landedSha || !change.hostPr || change.hostClosed) return;
  const hostPr = change.hostPr;
  const pull = await host.pull(service, team, repo, hostPr);
  if (pull.state === "open") {
    await host.close(service, team, repo, hostPr, `Landed as ${change.landedSha}`);
  }
  if (change.hostMarker && pull.head.ref === branches(change, change.hostMarker).branch) {
    await snapshot(host, service, team, change, change.hostMarker, "drop");
  }
  await service.db.transaction(team, async (tx) => {
    await tx`update own_changes set host_closed = true where repo = ${repo} and number = ${number}`;
    await event(tx, service, repo, number, hostPr, true);
  });
});
