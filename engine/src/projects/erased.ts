// What a project's erase leaves to other areas (the projects area's `erasing` seam): the hub's project_lead/erase.ts
// deletes the files of its screen recordings, attachments no other row holds and skill bundles no other skill holds;
// here its lead session's copy too (src/leads/copies.ts).
//
// Here the erase's own transaction queues a job, so nothing starts before its rows are gone for good:
// `projects.erase_objects` drops the objects from the team's store, by their rows, in its transaction (the store
// deletes the bytes after, with none open: src/artifacts/objects.ts). A file another row took up meanwhile stays.
import type { ProjectRef } from "fleetd/contracts";
import { isSessionId } from "fleetd/hub/browser/check";
import { addJob, type JobHandler } from "../area.ts";
import { attachmentPath } from "../artifacts/attachments.ts";
import { objects } from "../artifacts/objects.ts";
import { dropFile } from "../artifacts/previews.ts";
import { bundlePath } from "../artifacts/skills.ts";
import { dirOf } from "../browser/store.ts";
import { ERASE_OBJECTS_JOB, type Erasing } from "./seams.ts";


type Objects = { recordings: string[]; blobs: string[]; skillBundles: string[]; leadCopies?: string[]; folderCopies?: string[] };

/** The erase's leftovers, queued in its transaction. */
export const ERASED: Erasing = {
  async erased(tx, _r: ProjectRef, what) {
    const { recordings, blobs, skillBundles, leadCopies = [], folderCopies = [] } = what;
    if (recordings.length + blobs.length + skillBundles.length + leadCopies.length + folderCopies.length > 0) {
      await addJob(tx, ERASE_OBJECTS_JOB, {
        recordings,
        blobs,
        skillBundles,
        ...(leadCopies.length ? { leadCopies } : {}),
        ...(folderCopies.length ? { folderCopies } : {}),
      } satisfies Objects);
    }
  },
};

/** `projects.erase_objects`: the erased project's objects go from the store; one another row holds now stays. */
export const eraseObjects: JobHandler = async ({ tx, team, service }, job) => {
  const { recordings, blobs, skillBundles, leadCopies = [], folderCopies = [] } = job.data as Objects;
  const store = objects(service, team, tx);
  // An id that is no session id has no objects of its own: it is skipped, never tried again for ever.
  for (const sessionId of recordings) if (isSessionId(sessionId)) await store.dropUnder(dirOf(sessionId));
  const heldBlobs = new Set((await tx<{ sha256: string }[]>`select distinct sha256 from attachments where sha256 = any (${tx.array(blobs, "text")}::text[])`).map((r) => r.sha256));
  for (const sha of blobs) if (!heldBlobs.has(sha)) await dropFile(store, attachmentPath(sha), sha);
  const heldBundles = new Set(
    (await tx<{ bundle_sha: string }[]>`select distinct bundle_sha from skills where bundle_sha = any (${tx.array(skillBundles, "text")}::text[])`).map((r) => r.bundle_sha),
  );
  for (const sha of skillBundles) if (!heldBundles.has(sha)) await store.drop(bundlePath(sha));
  // Its lead sessions' copies (src/leads/copies.ts `copyPath`), unless a bot's copy names that session again.
  const heldCopies = new Set((await tx<{ thread_id: string }[]>`select thread_id from lead_copies where thread_id = any (${tx.array(leadCopies, "text")}::text[])`).map((r) => r.thread_id));
  for (const thread of leadCopies) if (!heldCopies.has(thread) && SEGMENT.test(thread)) await store.dropUnder(["leads", "copy", thread]);
  // Its folder's copies off a computer of the team's, and its Git history (`hosted/b/<projectId>/folder` and `/history`),
  // unless another bot still shares that id.
  for (const projectId of folderCopies) {
    if (!SEGMENT.test(projectId)) continue;
    const [still] = await tx`select 1 from projects where project_id = ${projectId} limit 1`;
    if (still) continue;
    for (const kept of ["folder", "history"]) await store.dropUnder(["hosted", "b", projectId, kept]);
  }
};

/** A plain name of an object's path (src/artifacts/objects.ts): an id that isn't one has no objects of its own. */
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

