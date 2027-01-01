// People's reviews on GitHub (the hub's hub/reviews/people.ts and the gate's people pass): what a person has open on a
// PR in the train holds its Change as a reviewer's blocking findings do, and each new one goes to the author task.
// The query, what counts as open, and the words are the hub's (`fleetd/hub/reviews/people_rules`, imported).
//
// What the hub keeps in memory, and where it is here:
// - When each repo was read, and its backoff. Here a read is a job per repo (`train.people`, one per repo by a
//   `train_waits` row of kind `train_people`, as the step), every `POLL_MS` while the repo has Changes the hub
//   watches. Its reads of GitHub hold no transaction; what they found is the `review_people` rows, each with when it
//   was read, and what went to the author is `review_people_sent`. A read that fails keeps what was found before,
//   counts as a read for the gate (as the hub's gate goes on with what it kept), and is tried again at the next read.
//   A repo on GitCafe or Origin isn't let go on by a failed read: the gate holds the PR until one is good.
// - The gate's own read before it calls a Change ready. Here the gate (./reviews.ts `look`) asks for a read now when
//   the Change's PR wasn't read in the last `FRESH_MS`, and waits for it.
import type { Change } from "fleetd/contracts";
import { findingsText, FRESH_MS, holdWhy, peopleHold as heldBy, type PersonFinding, POLL_MS, readPeople, WATCHED } from "fleetd/hub/reviews/people_rules";
import { prKey } from "fleetd/hub/reviews/verdict_input";
import { provesApproval } from "fleetd/hub/train/host_rules";
import { BLOCKED_PREFIX, peopleUnread } from "fleetd/hub/train/notes";
import { fixYourPr } from "fleetd/hub/train/prompts";
import type { Clock } from "fleetd/shared/clock";
import { changeLabel, hostOf, isOwn, parsePrUrl } from "fleetd/shared/git_host";
import { addJob, outsideJob, type Service, type Tx } from "../area.ts";
import { type TrainDeps, update } from "./changes.ts";
import { loadAppPersonCommentsForPrs } from "./github_threads.ts";
import * as own from "./own.ts";
import { ownFindings } from "./own_threads.ts";
import { note } from "./note.ts";
import { askReviewLead } from "./review_lead.ts";
import { take } from "./lease.ts";
import { lock } from "./locks.ts";
import * as prompts from "./prompts.ts";
import * as records from "./records.ts";

export const PEOPLE_JOB = "train.people";
const PEOPLE_WAIT = "train_people";
/** How many PRs one query reads, as the hub's. */
const CHUNK = 20;
const peopleKey = (repo: string) => `people:${repo.toLowerCase()}`;
/** A clean verdict is bound to the Change's patch (the hub's train/batch.ts `reviewed`). */
export const reviewed = (c: Change) => c.patchId !== undefined && c.reviews.some((r) => r.blocking === 0 && r.patchId === c.patchId);

/** The repo's next read is a new job; any older one ends when it finds it isn't the repo's. */
export async function schedulePeople(tx: Tx, repo: string, atMs: number, inSeconds = 0): Promise<void> {
  const jobId = await addJob(tx, PEOPLE_JOB, { repo: repo.toLowerCase() }, inSeconds);
  await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state) values (${peopleKey(repo)}, ${PEOPLE_WAIT}, ${repo.toLowerCase()}, ${jobId}, ${atMs}, 'waiting')
    on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms`;
}

/** Adds the repo's reads unless they run. */
export async function ensurePeople(tx: Tx, repo: string, atMs: number): Promise<void> {
  const has = await tx`select 1 from train_waits where change_id = ${peopleKey(repo)} and kind = ${PEOPLE_WAIT}`;
  if (has.length === 0) await schedulePeople(tx, repo, atMs);
}

/** A review found just before a direct ref write goes back to the gate without spending a merge retry. */
export class DraftReview extends Error {
  constructor(readonly findings: PersonFinding[]) {
    super("The GitHub draft has open reviews.");
  }
}

export async function savePeople(tx: Tx, url: string, at: number, findings: PersonFinding[]) {
  await tx`insert into review_people (pr_key, read_ms, data) values (${prKey(url)}, ${at}, ${JSON.stringify(findings)}::text::jsonb)
    on conflict (team_id, pr_key) do update set read_ms = excluded.read_ms, data = excluded.data`;
}

/** What people have open on the PR, as its last read found it, and when that was; undefined: never read. */
export async function openOf(tx: Tx, pr: string): Promise<{ open: PersonFinding[]; readMs: number } | undefined> {
  const [row] = await tx<{ data: PersonFinding[]; read_ms: string }[]>`select data, read_ms from review_people where pr_key = ${prKey(pr)}`;
  const open = Array.isArray(row?.data) ? row.data : [];
  const ref = parsePrUrl(pr);
  if (ref && isOwn(ref.number)) {
    open.push(...await ownFindings(tx, ref.repo, ref.number));
    return { open, readMs: Number(row?.read_ms ?? 0) };
  }
  return row ? { open, readMs: Number(row.read_ms) } : undefined;
}

/** The hold's note on a Change in review, unless the reviewer's blocking findings already say why it waits. */
async function holdNote(tx: Tx, clock: Clock, change: Change, text: string): Promise<void> {
  const now = await records.get(tx, change.changeId);
  if (now?.state === "reviewing" && !now.lastError?.startsWith(BLOCKED_PREFIX)) await note(tx, clock, change.changeId, text);
}

/**
 * The gate's check before it calls the Change ready (the hub's `unlessHeld`): true while it must wait. A PR not read in
 * the last `FRESH_MS` is read now, and the Change waits for it; one a person holds waits, with the hold's note.
 */
export async function peopleHold(at: { tx: Tx; service: Service; team: string }, change: Change): Promise<boolean> {
  const { tx, service } = at;
  const nowMs = service.clock.now();
  const read = await openOf(tx, change.prUrl);
  if (!read || nowMs - read.readMs >= FRESH_MS) {
    await schedulePeople(tx, change.repo, nowMs);
    return true;
  }
  if (read.open.length === 0) return false;
  const why = `${heldBy(change.repo)}${holdWhy(read.open)}`;
  if (!change.taskId) {
    await askReviewLead(at, change, `No writer for this PR. Use review_read to see the open ${hostOf(change.repo).name} reviews and arrange fixes. ${why}`);
  }
  const now = await records.get(tx, change.changeId);
  if (!now?.lastError?.startsWith(why)) await holdNote(tx, service.clock, change, why);
  return true;
}

/** Findings of a person's going to the author once the read's writes are in. */
type Send = { change: Change; author: string; text: string; fresh: PersonFinding[]; why: string };

/** The findings with something not sent to the writer yet. */
async function unsent(tx: Tx, pr: string, findings: PersonFinding[]): Promise<PersonFinding[]> {
  const sent = new Set((await tx<{ key: string }[]>`select key from review_people_sent where pr_key = ${prKey(pr)}`).map((r) => r.key));
  return findings.filter((f) => f.keys.some((k) => !sent.has(k)));
}

async function markSent(tx: Tx, pr: string, findings: PersonFinding[]): Promise<void> {
  for (const f of findings) for (const k of f.keys) await tx`insert into review_people_sent (pr_key, key) values (${prKey(pr)}, ${k}) on conflict do nothing`;
}

/**
 * After a read (the hub's `afterPeopleRead`): open findings send a reviewed Change in the train back to review, new
 * ones go to the writer, and a Change their answer releases is looked at again.
 */
async function afterRead(tx: Tx, service: Service, change: Change, look: (c: Change) => Promise<void>, out: Send[]): Promise<void> {
  const open = (await openOf(tx, change.prUrl))?.open ?? [];
  const why = `${heldBy(change.repo)}${holdWhy(open)}`;
  if (open.length > 0 && ["ready", "rebasing", "ci", "merging"].includes(change.state) && reviewed(change)) {
    await update(tx, service.clock, change.changeId, ["ready", "rebasing", "ci", "merging"], (c) => ({ ...c, state: "reviewing", lastError: records.errorText(why) }));
  }
  const fresh = await unsent(tx, change.prUrl, open);
  if (fresh.length > 0) {
    const author = await records.currentWriter(tx, change);
    if (author === undefined) {
      // No fictitious delivery to a writer. The gate sends the lead a durable request once
      // its own review settles; while it needs a decision, review_read includes these too.
      if (!change.lastError) await holdNote(tx, service.clock, change, why);
    } else {
      const local = fresh.filter((f) => f.url.startsWith("fleetd://"));
      const remote = fresh.filter((f) => !f.url.startsWith("fleetd://"));
      const linked = isOwn(change.prNumber) && remote.length ? (await own.get(tx, change.repo, change.prNumber))?.hostPr : undefined;
      const replies = local.map((f) => {
        const where = f.path ? ` on ${f.path}${f.line ? `:${f.line}` : ""}` : "";
        return `Blocking thread by ${f.by}${where}\n${f.said.map((s) => s.text).join("\n")}\n` +
          `Fix it and push, then reply with change action comment, change ${change.repo} ${changeLabel(change.prNumber)}, replyTo ${JSON.stringify(f.threadId)} and body. Leave resolution to the person.`;
      });
      if (remote.length) replies.push(findingsText(linked ? { ...change, prNumber: linked } : change, remote));
      const problem = `people reviewed it on ${local.length ? "fleetd" : hostOf(change.repo).name}: ${holdWhy(fresh)}`;
      const text = fixYourPr(await prompts.forTask(tx, change.projectRef, author), change, problem, replies.join("\n\n"));
      out.push({ change, author, text, fresh, why });
    }
  }
  const now = await records.get(tx, change.changeId);
  if (open.length === 0 && now?.state === "reviewing" && now.lastError?.startsWith(heldBy(change.repo))) {
    await note(tx, service.clock, change.changeId, `people's reviews on ${hostOf(change.repo).name} are answered`);
  }
  // A Change in review the gate held for this read goes on now: ready, if its patch is reviewed clean and no person
  // holds it.
  const after = await records.get(tx, change.changeId);
  if (after?.state === "reviewing") await look(after);
}

/**
 * `train.people`: reads the repo's watched PRs' reviews on GitHub with no transaction open, keeps what it found, and
 * acts on it under each Change's gate lock. `look` is the gate's look at a Change in review (./reviews.ts).
 */
export const peopleJob = (deps: TrainDeps, look: (tx: Tx, team: string, service: Service, change: Change) => Promise<void>) =>
  outsideJob(async ({ team, service }, job) => {
    const { repo } = job.data as { repo: string };
    const { db, clock } = service;
    const seen = await db.transaction(team, async (tx) => {
      const mine = await tx`select 1 from train_waits where change_id = ${peopleKey(repo)} and kind = ${PEOPLE_WAIT} and head = ${job.jobId}`;
      if (mine.length === 0) return undefined;
      const watched = await records.inTrain(tx, repo, WATCHED);
      // Nothing to watch: the reads stop until a Change of the repo goes to review again.
      if (watched.length === 0) {
        await tx`delete from train_waits where change_id = ${peopleKey(repo)} and kind = ${PEOPLE_WAIT} and head = ${job.jobId}`;
        return undefined;
      }
      const lease = await take(tx, service, team, `train.people:${repo}`);
      if (!lease) await schedulePeople(tx, repo, clock.now(), POLL_MS / 1000);
      return lease ? { watched, lease } : undefined;
    });
    if (!seen) return;
    const { watched, lease } = seen;
    lease.start();
    try {
      const numbers = [...new Set(watched.map((c) => c.prNumber))];
      const found = new Map<number, PersonFinding[]>();
      let failure: unknown;
      try {
        for (let i = 0; i < numbers.length; i += CHUNK) {
          const chunk = numbers.slice(i, i + CHUNK);
          // A host other than GitHub has no such query: its client gives the open findings themselves.
          const read = await deps.github.people(service, team, repo, chunk);
          const appPersonCommentsByPr = read instanceof Map ? undefined : await loadAppPersonCommentsForPrs(service, team, repo, chunk);
          for (const [n, f] of read instanceof Map ? (read as Map<number, PersonFinding[]>) : readPeople(read, chunk, { appPersonCommentsByPr })) {
            found.set(n, f);
          }
        }
      } catch (error) {
        failure = error;
      }
      const out: Send[] = [];
      await db.transaction(team, async (tx) => {
        for (const change of watched) {
          const f = found.get(change.prNumber);
          // A failed read keeps what was found before, and counts as a read: the gate goes on with what it kept.
          if (f === undefined) {
            if (provesApproval(repo)) continue;
            await tx`insert into review_people (pr_key, read_ms, data) values (${prKey(change.prUrl)}, ${clock.now()}, '[]'::jsonb)
              on conflict (team_id, pr_key) do update set read_ms = excluded.read_ms`;
          } else {
            await savePeople(tx, change.prUrl, clock.now(), f);
          }
        }
        if (failure === undefined || provesApproval(repo)) {
          for (const c of watched) {
            await lock(tx, `gate:${c.changeId}`);
            // Where the host itself may not hold a merge for them, a PR waits until they are read. One whose status says
            // what a person asked for still waits for that.
            if (!found.has(c.prNumber) && provesApproval(repo)) {
              if (!(await records.get(tx, c.changeId))?.lastError?.startsWith(heldBy(repo))) await holdNote(tx, clock, c, peopleUnread(c.repo));
              continue;
            }
            const now = await records.get(tx, c.changeId, true);
            if (now && WATCHED.includes(now.state)) await afterRead(tx, service, now, (x) => look(tx, team, service, x), out);
          }
        }
        await schedulePeople(tx, repo, clock.now(), POLL_MS / 1000);
      });
      // Messages go once the read's writes are in; what went is marked, what didn't is said on the Change.
      for (const s of out) {
        let why: string;
        try {
          await deps.reviewers.message(service, team, s.change.projectRef, s.author, s.text);
          why = `${s.why}; sent to ${s.author}`;
        } catch (error) {
          why = `${s.why}; sending them to ${s.author} failed: ${(error as Error).message}`;
        }
        await db.transaction(team, async (tx) => {
          if (why.endsWith(`sent to ${s.author}`)) await markSent(tx, s.change.prUrl, s.fresh);
          await holdNote(tx, service.clock, s.change, why);
        });
      }
      // The next read is a minute away; what was kept stands meanwhile.
      if (failure !== undefined) console.warn(`reviews: people's reviews on ${repo} not read: ${failure instanceof Error ? failure.message : String(failure)}`);
    } finally {
      await lease.release();
    }
  });
