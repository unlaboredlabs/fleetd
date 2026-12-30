// A GitHub draft of a change that still lands in fleetd. Keep its number even
// after it closes so neither discovery nor a pasted URL can enqueue it again.
import { randomUUID } from "node:crypto";
import { ToolError } from "fleetd/shared/errors";
import { changeLabel, isOwn, prUrl } from "fleetd/shared/git_host";
import { jobNow, outsideJob, type Call, type Service, type Tx } from "../area.ts";
import { GithubError } from "../github/index.ts";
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

async function link(tx: Tx, service: Service, change: own.OwnChange, hostPr: number) {
  const { repo, number } = change;
  const [linked] = await tx`update own_changes set host_pr = ${hostPr}
    where repo = ${repo} and number = ${number} and host_pr is null and host_marker = ${change.hostMarker!} returning landed_sha`;
  if (linked) await event(tx, service, repo, number, hostPr, false);
  if (linked?.landed_sha) await jobNow(tx, CLOSE_DRAFT, { repo, number });
}

// Older versions opened historical drafts on two scratch refs. Recover and
// remove those refs only at the revisions we pinned when the change landed.
function snapshotRefs(id: string) {
  const prefix = `fleetd/scratch/draft-${id}`;
  return { branch: `${prefix}/head`, base: `${prefix}/base` };
}

async function dropSnapshot(host: TrainGithub, service: Service, team: string, change: own.OwnChange, id: string) {
  const { repo, landedSha, landing } = change;
  if (!landedSha) return;
  const { branch, base } = snapshotRefs(id);
  const args = [service, team, repo] as const;
  const parent = landing?.sha === landedSha || landing?.tip === landedSha ? landing.base : (await host.commit(...args, landedSha)).parents[0];
  if (!parent) throw new ToolError("failed", "The landed commit has no parent to compare.");
  await host.deleteBranch(...args, branch, landedSha);
  await host.deleteBranch(...args, base, parent);
}

/** Match a pending creation only on its expected head in this repository. A fork copying the body is unrelated. */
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
  // A person may have retargeted the draft after GitHub accepted it.
  return pull.head.ref === change.branch || (!!change.landedSha && pull.head.ref === snapshotRefs(id).branch && pull.head.sha === change.landedSha);
}

/** A retry after losing the create response finds the same PR, including if somebody has since closed it. */
export async function recoverDraft(host: TrainGithub, service: Service, team: string, change: own.OwnChange) {
  const { repo, hostMarker } = change;
  if (!hostMarker || change.hostPr) return change;
  const refs = change.landedSha ? [snapshotRefs(hostMarker).branch, change.branch] : [change.branch];
  // The request may have started on the writer's branch just before landing.
  let found: Pull | undefined;
  for (const ref of refs) {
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
  if (change.landedSha) {
    if (change.hostMarker) await service.db.transaction(team, (tx) => jobNow(tx, CLOSE_DRAFT, { repo, number }));
    throw new ToolError("invalid", "This change has already landed.");
  }
  if (change.closedMs !== undefined) throw new ToolError("invalid", "This change was withdrawn. Its branch is still there.");
  return createDraft(host, service, team, change);
}

async function createDraft(host: TrainGithub, service: Service, team: string, change: own.OwnChange) {
  const { repo, number } = change;
  const id = change.hostMarker ?? randomUUID();
  await service.db.transaction(team, async (tx) => {
    const [opened] = await tx`update own_changes set host_marker = ${id} where repo = ${repo} and number = ${number}
      and closed_ms is null and host_pr is null and (host_marker is null or host_marker = ${id}) returning number`;
    if (!opened) {
      if ((await own.get(tx, repo, number))?.landedSha) throw new ToolError("invalid", "This change has already landed.");
      throw new ToolError("invalid", "This change is being updated.");
    }
  });
  const body = `This draft follows ${changeLabel(number)}. It will merge in fleetd.\n\n${marker(id)}\n\n${change.body}`;
  let made: number;
  try {
    made = await host.openPull(service, team, repo, change.branch, change.base, change.title, body, true);
  } catch (error) {
    // A definite refusal didn't create a draft. An uncertain request is reconciled on the next look.
    if (error instanceof GithubError && error.status && error.status < 500) {
      // The first request could have succeeded just before GitHub refused a duplicate.
      if (change.hostMarker) {
        const recovered = await recoverDraft(host, service, team, change);
        if (recovered.hostPr) return { url: prUrl(repo, recovered.hostPr) };
      }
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
  // After landing, wait for the opener to finish before looking for its PR.
  const change = row.landedSha ? row : await recoverDraft(host, service, team, row);
  const { repo, number, hostPr } = change;
  if (!hostPr) {
    // The service may have died after storing the marker but before sending the
    // request. Finish that write on the next train read, outside the page's lease.
    if (!change.hostMarker || (change.closedMs !== undefined && !change.landedSha)) return change;
    const lease = await service.db.transaction(team, (tx) => take(tx, service, team, actionKey(repo, number)));
    if (!lease && change.landedSha) throw new Error("Waiting for the draft request to finish");
    if (!lease) return change;
    lease.start();
    try {
      const current = await service.db.transaction(team, (tx) => own.get(tx, repo, number));
      if (!current || current.hostMarker !== change.hostMarker || current.hostPr || (current.closedMs !== undefined && !current.landedSha)) return current ?? change;
      if (current.landedSha) return await recoverDraft(host, service, team, current);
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

// A fresh close can be queued while a previous worker is finishing. Serialize them per change.
export const closeDraft = (host: TrainGithub) => outsideJob(async ({ service, team }, job) => {
  const { repo, number, snapshot: requested } = job.data as { repo: string; number: number; snapshot?: string };
  let change = await service.db.transaction(team, (tx) => own.get(tx, repo, number));
  if (!change?.landedSha || change.hostClosed) return;
  const id = change.hostMarker;
  if (requested && requested !== id) return;
  if (id && !change.hostPr) {
    change = await syncDraft(host, service, team, change);
    if (change.hostMarker !== id) return;
    if (!change.hostPr) return dropSnapshot(host, service, team, change, id);
  }
  if (!change.hostPr || change.hostClosed) return;
  const hostPr = change.hostPr;
  const pull = await host.pull(service, team, repo, hostPr);
  if (pull.state === "open") {
    await host.close(service, team, repo, hostPr, `Landed as ${change.landedSha}`);
  }
  if (change.hostMarker && pull.head.ref === snapshotRefs(change.hostMarker).branch) {
    await dropSnapshot(host, service, team, change, change.hostMarker);
  }
  await service.db.transaction(team, async (tx) => {
    await tx`update own_changes set host_closed = true where repo = ${repo} and number = ${number}`;
    await event(tx, service, repo, number, hostPr, true);
  });
}, { key: ({ data }) => {
  const { repo, number } = data as { repo: string; number: number };
  return `${CLOSE_DRAFT}:${repo}#${number}`;
} });
