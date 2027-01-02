// A no-repo bot's folder files kept in the workspace's object store and synced at each turn end,
// plus target own-machine checkout setup when a lead runs on a machine other than its bot's
// canonical `ProjectRef` machine.
//
// Storage layout: own-machine folder copies live under `hosted/b/<projectId>/folder` in `hosted_copies` and object
// storage (`hosted/b/<projectId>/folder/f/<gen>/<i>`), zstd-compressed and sealed under the team's `seal` key with
// `KEEP = 2` retention and monotonic `packedMs` rules. Keeping them under `botAt(projectId)` means erasing the bot
// deletes them automatically, while avoiding rolling-deploy collisions with `hosted/b/<projectId>` archives (whose tar
// entries carry a top-level `<inner>/` wrapper directory, whereas own-machine `folder_copy` produces root-relative
// entries with `inner: "."`).
import { slugOr } from "fleetd/hub/projects/adding";
import { cloneUrl, githubRepoOfKey } from "fleetd/shared/git_host";
import { createHash, randomBytes } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { FOLDER_COPY_MAX_BYTES, FOLDER_COPY_PIECE } from "fleetd/shared/folder_copy";
import { CAP_FOLDER_COPY, CAP_FOLDER_MAKE, CAP_FOLDER_RESTORE, CAP_GIT_HISTORY, CAP_REPOS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { FOLDER_NOT_EMPTY, type SessionCall } from "fleetd/shared/sessions";
import { failure, type Job, outsideJob, type Service, type Tx } from "../area.ts";
import { objects } from "../artifacts/objects.ts";
import { forEveryBot } from "../hidden.ts";
import { machineLink } from "../link/area.ts";
import { cloneCall, CLONE_TIMEOUT_MS, SCAN_TIMEOUT_MS } from "../projects/discover.ts";
import { stillKept } from "../projects/erase.ts";
import { projectGet, repos } from "../projects/store.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { botAt, folderPieces, genOf, KEEP, sweep, takePieces } from "./folder_copies.ts";
import { hasHistory, leadsAt, restoreHistory } from "./history.ts";
import { hasGitHubRepo, historyGet, keptHistory, type StoredHistory } from "./kept_history.ts";
import { leadGet, threadOf } from "./lead_wakes.ts";
import { hasFallbackPlace } from "./place.ts";

export { hasGitHubRepo };

export const FOLDER_COPY_JOB = "leads.folder_copy";

/** Where own-machine no-repo folder copies are stored in object storage and `hosted_copies`. */
export const botFolderAt = (projectId: string) => [...botAt(projectId), "folder"] as const;

export type StoredFolderCopy = {
  gen: string;
  packedMs: number;
  /** The team's computer it was made on; none of one of fleetd's, or of a copy older than this. */
  from?: string;
  /** The bot's original computer, once it was put into the folder there (`bringBack`). */
  laidOn?: string;
  kind: "tar" | "repo";
  inner: string;
  parts: number;
  bytes: number;
  sha256: string;
};

export type RankedFolderCopy = StoredFolderCopy & { at: readonly string[] };

type FolderCopyReply = {
  kind: "folder_copy";
  projectId: string;
  offset: number;
  size: number;
  sha256: string;
  dataB64: string;
  more: boolean;
};

/**
 * Every kept tar folder copy for `projectId`, newest `packedMs` first, combining both hosted copies
 * (`hosted/b/<projectId>`) and own-machine copies (`hosted/b/<projectId>/folder`).
 */
export async function newestFolderCopies(service: Service, team: string, projectId: string): Promise<RankedFolderCopy[]> {
  const hostedKey = botAt(projectId);
  const ownKey = botFolderAt(projectId);
  const rows = await service.db.transaction(team, (tx) =>
    tx<{ at: string; copies: StoredFolderCopy[] }[]>`
      select at, copies from hosted_copies where at in (${hostedKey.join("/")}, ${ownKey.join("/")})`,
  );
  const out: RankedFolderCopy[] = [];
  for (const row of rows) {
    const at = row.at === ownKey.join("/") ? ownKey : hostedKey;
    for (const c of row.copies ?? []) {
      if (c.kind === "tar") out.push({ ...c, at });
    }
  }
  return out.sort((a, b) => b.packedMs - a.packedMs);
}

/** Notes that `copy` was put into the bot's folder on its original computer. */
const laid = (service: Service, team: string, copy: RankedFolderCopy, on: string) =>
  service.db.transaction(team, async (tx) => {
    const at = copy.at.join("/");
    const [row] = await tx<{ copies: StoredFolderCopy[] }[]>`select copies from hosted_copies where at = ${at} for update`;
    if (row) await tx`update hosted_copies set copies = ${row.copies.map((c) => (c.gen === copy.gen ? { ...c, laidOn: on } : c))} where at = ${at}`;
  });

/** The checksum of the newest copy kept off a computer of the team's, when that was `on`. */
export async function heldFolder(tx: Tx, projectId: string, on: string): Promise<string | undefined> {
  const [row] = await tx<{ copies: StoredFolderCopy[] }[]>`select copies from hosted_copies where at = ${botFolderAt(projectId).join("/")}`;
  return row?.copies?.[0]?.from === on ? row.copies[0].sha256 : undefined;
}

/** Where the folders of the repo `projectId` on `on` that no agent is sent to are noted, among its rows of `hosted_copies`:
 * those another took the place of (`old`), and those being filled (`new`), one of each bot (`putBack`). */
const besideAt = (projectId: string, kind: "old" | "new", on: string, key: string) => [...botAt(projectId), kind, on, key].join("/");

/** The folders on `on` that another took the place of when the repo `projectId` was put back there: what is only in them
 * stays only there.
 * Only what the asker sees: whoever asks for a repo sees a bot that has it, and with it the repo's folders. */
export const earlierFolders = async (tx: Tx, projectId: string, on: string): Promise<string[]> =>
  (await tx<{ path: string }[]>`select copies #>> '{0,path}' as path from hosted_copies where starts_with(at, ${besideAt(projectId, "old", on, "")}) order by at`).map((row) => row.path);

/** Whether `projectId` has any kept tar folder copy in object storage (from either an own machine or fleetd's computers). */
export async function hasFolderCopy(tx: Tx, projectId: string): Promise<boolean> {
  const rows = await tx<{ copies: StoredFolderCopy[] }[]>`
    select copies from hosted_copies where at in (${botAt(projectId).join("/")}, ${botFolderAt(projectId).join("/")})`;
  return rows.some((r) => (r.copies ?? []).some((c) => c.kind === "tar"));
}

/** Sends a `folder_copy` or `folder_restore` wire call to an own machine. */
async function callFolderOp(service: Service, team: string, machineId: string, op: "read" | "project", call: Record<string, unknown>, waitMs: number): Promise<unknown> {
  return await executors(service).call(team, machineId, op, call as unknown as SessionCall, waitMs);
}

/**
 * `leads.folder_copy`: pulls a no-repo bot's folder archive from the own machine its lead runs on after a turn end and
 * stores it zstd-compressed + sealed in object storage under `hosted/b/<projectId>/folder`. Skips transfer when sha256 is unchanged.
 */
export const folderCopyJob = outsideJob(
  async ({ team, service, clock }, job: Job) => {
    const { projectRef: r, threadId } = job.data as { projectRef: ProjectRef; threadId?: string };
    const ready = await service.db.transaction(team, async (tx) => {
      const lead = await leadGet(tx, r);
      const on = lead ? threadOf(lead).machineId : undefined;
      if (!lead || !on || on === RUNNER_ID) return undefined;
      if (threadId !== undefined && lead.threadId !== threadId) return undefined;
      if (!(await hasFallbackPlace(tx, clock.now(), on))) return undefined;
      if (await hasGitHubRepo(tx, r)) return undefined;
      const link = await machineLink(tx, on);
      if (!link?.linked || !link.capabilities.includes(CAP_FOLDER_COPY)) return undefined;
      return { on, prevSha256: await heldFolder(tx, r.projectId, on) };
    });
    if (!ready) return;
    await pullFolder(service, team, r, ready.on, ready.prevSha256).catch((error) =>
      console.warn(`leads: ${team}: the bot folder of ${r.projectId} on ${ready.on} wasn't copied: ${failure(error)}`),
    );
  },
  { key: (job) => `${FOLDER_COPY_JOB}:${(job.data as { projectRef: ProjectRef }).projectRef.machineId}/${(job.data as { projectRef: ProjectRef }).projectRef.projectId}` },
);

/** The bot's folder on `on`, kept as its newest copy; nothing moves when it is the one of `prevSha256`, which `dated`
 * says is the folder as of now. Throws why it couldn't be. */
export async function pullFolder(service: Service, team: string, r: ProjectRef, on: string, prevSha256: string | undefined, dated = false): Promise<void> {
  const at = botFolderAt(r.projectId);
  const atKey = at.join("/");
  const packedMs = service.clock.now();
  const gen = genOf(packedMs);
  const ask = async (from: { offset?: number; sha256?: string }) => {
    const reply = (await callFolderOp(service, team, on, "read", { op: "folder_copy", projectId: r.projectId, ...from }, READ_TIMEOUT_MS)) as FolderCopyReply;
    if (reply.kind !== "folder_copy") throw new Error(`${on} answered ${reply.kind} for folder_copy`);
    return reply;
  };
  const first = await ask(prevSha256 ? { sha256: prevSha256 } : {});
  // Unchanged folder: node matched prevSha256 and skipped transfer.
  if (first.dataB64 === "" && !first.more && prevSha256 !== undefined && first.sha256 === prevSha256) {
    if (dated) {
      await service.db.transaction(team, (tx) =>
        tx`update hosted_copies set copies = jsonb_set(copies, '{0,packedMs}', to_jsonb(greatest((copies #>> '{0,packedMs}')::bigint, ${packedMs}::bigint)))
          where at = ${atKey} and copies #>> '{0,sha256}' = ${prevSha256} and copies #>> '{0,from}' = ${on}`,
      );
    }
    return;
  }
  if (first.size > FOLDER_COPY_MAX_BYTES) throw new Error(`the folder's copy is ${first.size} bytes, more than a computer takes back`);
  // A piece after the first names the archive it continues (the first answer's sha256): the node goes on from
  // `offset` only for that archive, and starts over from 0 for a call without it (fleetd's `folderCopyPiece`).
  const parts = await takePieces(service, team, at, gen, first, (offset, sha256) => ask({ offset, sha256 }));
  const copy: StoredFolderCopy = { gen, packedMs, from: on, kind: "tar", inner: ".", parts, bytes: first.size, sha256: first.sha256 };
  const copies = await service.db.transaction(team, async (tx) => {
    if (!(await stillKept(tx, r))) return undefined;
    const [row] = await tx<{ copies: StoredFolderCopy[] }[]>`select copies from hosted_copies where at = ${atKey} for update`;
    const now = row?.copies ?? [];
    if (now[0] && now[0].packedMs > copy.packedMs) return undefined;
    if (now[0]?.sha256 === copy.sha256 && now[0].bytes === copy.bytes && now[0].from === on) return undefined;
    const next = [copy, ...now.filter((c) => c.gen !== copy.gen)].slice(0, KEEP);
    await tx`insert into hosted_copies (at, copies) values (${atKey}, ${next}) on conflict (team_id, at) do update set copies = excluded.copies`;
    return next;
  });
  if (copies) await sweep(service, team, at, copies, "leads");
  else await objects(service, team).deleteUnder([...at, "f", gen]).catch(() => 0);
}

const BLOCK = 512;

/** A box's copy (GNU tar, `<inner>/…`) with the folder's own `.git` left out as it streams by, as a computer's node
 * packs it (`folder_copy`): only what is left counts against, and is held up to, what a computer takes. */
async function withoutGit(pieces: AsyncIterable<Uint8Array>, inner: string): Promise<{ bytes: number; sha256: string; pieces: Uint8Array[] }> {
  const from = pieces[Symbol.asyncIterator]();
  const kept: Uint8Array[] = [];
  let bytes = 0;
  let piece: Uint8Array = new Uint8Array(0);
  /** The next `n` bytes, each part of them given to `to`. */
  const read = async (n: number, to: (part: Uint8Array) => void) => {
    while (n > 0) {
      if (piece.length === 0) {
        const next = await from.next();
        if (next.done) throw new Error("its archive ends early");
        piece = next.value;
        continue;
      }
      const part = piece.subarray(0, n);
      to(part);
      piece = piece.subarray(part.length);
      n -= part.length;
    }
  };
  const keep = (part: Uint8Array) => {
    bytes += part.length;
    if (bytes > FOLDER_COPY_MAX_BYTES) throw new Error(`its files are more than the ${FOLDER_COPY_MAX_BYTES} bytes a computer takes`);
    kept.push(part.slice());
  };
  const some = async (n: number) => {
    const parts: Uint8Array[] = [];
    await read(n, (part) => parts.push(part));
    return Buffer.concat(parts);
  };
  const text = (b: Buffer) => b.toString("utf8").replace(/\0[^]*$/u, "");
  // A name over 100 bytes comes before its entry, in an entry of its own (`L`; a link's target, `K`).
  let before: Buffer[] = [];
  let long: string | undefined;
  for (;;) {
    const head = await some(BLOCK);
    if (head.every((b) => b === 0)) break;
    const size = Number.parseInt(text(head.subarray(124, 136)).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("its archive can't be read");
    const body = Math.ceil(size / BLOCK) * BLOCK;
    const type = String.fromCharCode(head[156]!);
    if (type === "L" || type === "K") {
      const name = await some(body);
      if (type === "L") long = text(name);
      before.push(head, name);
      continue;
    }
    const path = (long ?? text(head.subarray(0, 100))).replace(/\/$/u, "");
    if (path === `${inner}/.git` || path.startsWith(`${inner}/.git/`)) await read(body, () => {});
    else {
      for (const part of [...before, head]) keep(part);
      await read(body, keep);
    }
    before = [];
    long = undefined;
  }
  keep(new Uint8Array(BLOCK * 2));
  const tar = Buffer.concat(kept);
  return { bytes, sha256: createHash("sha256").update(tar).digest("hex"), pieces: [tar] };
}

export type RestoreOutcome = "restored" | "none" | "failed";

/**
 * Restores the newest readable tar folder copy of `projectId` from object storage onto own machine `machineId` at `destPath` via
 * `folder_restore`. Returns:
 * - `"none"` when no tar folder copy exists in object storage;
 * - `"restored"` when a copy was restored cleanly;
 * - `"failed"` when copies exist in object storage but the node lacks `CAP_FOLDER_RESTORE` or every restore attempt failed.
 * `keepGit`: the folder there has the bot's real Git history, which a `.git` made on fleetd's computers never goes over. A
 * box's copy too big for a computer with its `.git` goes without it as well.
 */
export async function restoreFolderToNode(service: Service, team: string, projectId: string, machineId: string, destPath: string, newestOnly = false, keepGit = false): Promise<RestoreOutcome> {
  const copies = (await newestFolderCopies(service, team, projectId)).slice(0, newestOnly ? 1 : undefined);
  if (copies.length === 0) return "none";
  const canRestore = await service.db.transaction(team, async (tx) => {
    const link = await machineLink(tx, machineId);
    return link?.linked === true && link.capabilities.includes(CAP_FOLDER_RESTORE);
  });
  if (!canRestore) return "failed";
  for (const kept of copies) {
    try {
      // A node's own copy (`inner` ".") never holds a `.git`.
      const boxes = kept.inner !== "." && kept.inner !== "";
      const bare = boxes && (keepGit || kept.bytes > FOLDER_COPY_MAX_BYTES) ? await withoutGit(folderPieces(service, team, kept), kept.inner) : undefined;
      const copy = bare ? { ...kept, bytes: bare.bytes, sha256: bare.sha256 } : kept;
      const strip = copy.inner !== "." && copy.inner !== "" ? { stripPrefix: copy.inner } : {};
      if (copy.bytes === 0) {
        await callFolderOp(
          service,
          team,
          machineId,
          "project",
          { op: "folder_restore", projectId, path: destPath, offset: 0, sha256: copy.sha256, dataB64: "", more: false, ...strip },
          READ_TIMEOUT_MS,
        );
        return "restored";
      }
      let offset = 0;
      for await (const piece of bare?.pieces ?? folderPieces(service, team, copy)) {
        for (let at = 0; at < piece.length; at += FOLDER_COPY_PIECE) {
          const part = piece.subarray(at, at + FOLDER_COPY_PIECE);
          const nextOffset = offset + part.length;
          const more = nextOffset < copy.bytes;
          await callFolderOp(
            service,
            team,
            machineId,
            "project",
            {
              op: "folder_restore",
              projectId,
              path: destPath,
              offset,
              sha256: copy.sha256,
              dataB64: Buffer.from(part).toString("base64"),
              more,
              ...strip,
            },
            READ_TIMEOUT_MS,
          );
          offset = nextOffset;
        }
      }
      return "restored";
    } catch (error) {
      console.warn(`leads: ${team}: folder copy ${kept.gen} for ${projectId} didn't restore onto ${machineId}: ${failure(error)}`);
    }
  }
  return "failed";
}

/** Records that the bot's checkout on `on` is as new as `ms`. */
const setUp = (service: Service, team: string, r: ProjectRef, on: string, ms: number) =>
  service.db.transaction(team, (tx) =>
    tx`update project_checkouts set updated_ms = ${ms}
      where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId} and run_machine_id = ${on} and repo_name = ''`,
  );

/**
 * Brings the bot's folder `dest` on `on` up to what is kept of it: the newest copy of its files, and the whole Git
 * history kept when a computer it worked on left the team (`wanted`, ./history.ts), when it isn't in there yet. The one
 * way back, to its original computer as to any other. `since`: how new the folder is by an earlier run of this, 0 when
 * none ended; the original one has none. `ownGit`: its `.git` is the bot's real one.
 *
 * A copy made on `on`, or put there before, is never newer than what is there now and never goes over it, so the files
 * are recorded before the history goes in. Nor does any while its lead works there, but for one that moves. A new folder
 * is recorded only once it has both: until then no bot worked there. So a run after one cut off, or whose answer was
 * lost, ends as one clean run does.
 */
async function bringBack(
  service: Service,
  team: string,
  r: ProjectRef,
  on: string,
  dest: string,
  { caps, wanted, ownGit }: { caps: readonly string[]; wanted?: StoredHistory; ownGit: boolean },
  since: number | undefined,
  opts: { refreshFolder?: boolean; newestOnly?: boolean; allowed?: () => Promise<void> },
): Promise<void> {
  const { projectId } = r;
  const fresh = since === 0;
  const missing = wanted && !(await hasHistory(service, team, projectId, wanted, on, dest)) ? wanted : undefined;
  if (!fresh && !opts.refreshFolder && !missing && (await service.db.transaction(team, (tx) => leadsAt(tx, r))).includes(on)) return;

  const newest = (await newestFolderCopies(service, team, projectId))[0];
  let now = since;
  if (!newest) now = Math.max(since ?? 0, service.clock.now());
  else {
    // Of an own machine's copy that doesn't say where it was made, only a move knows it wasn't here.
    const elsewhere = newest.from === undefined ? opts.refreshFolder || newest.at.length === botAt(projectId).length : newest.from !== on;
    if (fresh || (elsewhere && (since === undefined ? newest.laidOn !== on : newest.packedMs > since))) {
      await opts.allowed?.();
      // A `.git` made on fleetd's computers comes only into a new folder, where the kept history goes into it below.
      const outcome = await restoreFolderToNode(service, team, projectId, on, dest, opts.newestOnly, ownGit && !(fresh && missing));
      if (outcome === "restored") now = Math.max(service.clock.now(), newest.packedMs);
      // Throw so `leads.move` retries instead of silently starting in an empty folder.
      else if (outcome === "failed" && caps.includes(CAP_FOLDER_RESTORE)) throw new Error(`folder_restore failed for ${projectId} on ${on}`);
    }
  }
  const record = async () => {
    if (now === undefined || now === since) return;
    if (since !== undefined) await setUp(service, team, r, on, now);
    else if (newest) await laid(service, team, newest, on);
  };
  if (!fresh) await record();
  if (missing) {
    await opts.allowed?.();
    await restoreHistory(service, team, projectId, missing, on, dest);
  }
  if (fresh) await record();
}

/**
 * Ensures bot `r`'s workspace and node project registration exist on own machine `on` before launching a lead there.
 * - For repo bots: clones fresh via `repo_clone` (if not already present) and registers via `project_upsert`.
 * - For no-repo bots: creates folder via `folder_make(gitInit: false)`, restores newest stored folder copy via
 *   `folder_restore` (only advancing `project_checkouts.updated_ms` when restore succeeds or there is no copy), and
 *   registers via `project_upsert`. A repo added to a bot that is on no host, of which something is kept, is put back
 *   in a folder of its own (`putBack`), also on the bot's original computer; `ownOnly` leaves those as they are.
 * - Always records `project_checkouts` BEFORE `project_upsert` so the node's `project_upserted` / `snapshot` frames
 *   never create duplicate bot rows in `projects`, and runs `project_upsert` + missing extra repo clones idempotently
 *   on retry even when `project_checkouts` was already inserted by an earlier interrupted attempt.
 * Returns the workspaceRoot on `on` when a checkout was prepared/reused, or undefined when `on === r.machineId` or
 * the node lacks setup capabilities (e.g. minimal test mocks). `allowed`, when given, runs right before each folder
 * made, repository cloned and folder copy sent to `on`, and throws to send nothing if the workspace's placement rule
 * changed meanwhile.
 */
export async function ensureOnOwnMachine(
  service: Service,
  team: string,
  r: ProjectRef,
  on: string,
  opts: { refreshFolder?: boolean; newestOnly?: boolean; ownOnly?: boolean; allowed?: () => Promise<void> } = {},
): Promise<string | undefined> {
  if (on === RUNNER_ID) return undefined;
  const info = await service.db.transaction(team, async (tx) => {
    const project = await projectGet(tx, r);
    const link = await machineLink(tx, on);
    if (!project || !link?.linked) return undefined;
    const botRepos = await repos.of(tx, r);
    const checkouts = await tx<{ repo_name: string; node_project_id: string; workspace_root: string; updated_ms: string }[]>`
      select repo_name, node_project_id, workspace_root, updated_ms from project_checkouts
      where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId} and run_machine_id = ${on}`;
    const existing = checkouts.find((c) => c.repo_name === "");
    // Those of its added repos on no host of which something is kept: no computer can clone them.
    const added: { name: string; ref: ProjectRef; history?: StoredHistory }[] = [];
    for (const { name, repoKey, checkout } of opts.ownOnly ? [] : botRepos) {
      if (repoKey !== undefined || checkout.projectId === r.projectId || (on === r.machineId && checkout.machineId !== on)) continue;
      const history = await keptHistory(tx, checkout);
      if (history || (await hasFolderCopy(tx, checkout.projectId))) added.push({ name, ref: checkout, history });
    }
    return {
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      caps: link.capabilities,
      botRepos,
      added,
      history: await keptHistory(tx, r),
      existing: existing ? { workspaceRoot: existing.workspace_root, updatedMs: Number(existing.updated_ms) } : undefined,
      existingExtras: new Map(checkouts.filter((c) => c.repo_name !== "").map((c) => [`${c.repo_name}\n${c.node_project_id}`, c.workspace_root])),
    };
  });
  if (!info) return undefined;
  const ownRepo = info.botRepos.find((x) => x.checkout.projectId === r.projectId && githubRepoOfKey(x.repoKey) !== undefined);
  const ownSlug = githubRepoOfKey(ownRepo?.repoKey);

  const original = on === r.machineId;
  const { history } = info;
  // One made of the repo here has nothing to give it, unless the folder is new.
  const wanted = history && (history.from !== on || (!original && !info.existing?.updatedMs)) ? history : undefined;
  if ((wanted || info.added.some((x) => x.history && x.history.from !== on)) && !info.caps.includes(CAP_GIT_HISTORY)) {
    throw new ToolError("invalid", `fleetd on ${on} is too old to put ${info.title}'s Git history back.`, `Update fleetd on ${on}, then try again.`);
  }
  const ownGit = history !== undefined || (original && info.botRepos.some((x) => x.checkout.projectId === r.projectId && x.repoKey === undefined));
  const back = (dest: string, since?: number) => bringBack(service, team, r, on, dest, { caps: info.caps, wanted, ownGit }, since, opts);

  // Node doesn't advertise repo/folder setup capabilities (e.g. minimal unit test fake node): let launch proceed directly.
  if (!original && !info.existing && (ownSlug ? !info.caps.includes(CAP_REPOS) : !info.caps.includes(CAP_FOLDER_MAKE))) return undefined;

  let scan: { cloneRoot: string; projectsRoot?: string; repos: { path: string }[] } | undefined;
  const getScan = async () => {
    if (scan) return scan;
    const out = await executors(service).call(team, on, "read", { op: "repo_scan" }, SCAN_TIMEOUT_MS);
    if (out.kind !== "repos") throw new Error(`node ${on} didn't return repo_scan`);
    scan = out;
    return out;
  };

  const shortOf = (projectId: string, or: string) => projectId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || or;
  const cloned = async (projectId: string, repo: string, name: string): Promise<string> => {
    const scanned = await getScan();
    const path = `${scanned.cloneRoot.replace(/\/+$/, "")}/${name}`;
    if (!scanned.repos.some((sr) => sr.path.replace(/\/+$/, "") === path)) {
      const call = await cloneCall(service, team, on, `lead-place:${projectId}:${on}`, `${cloneUrl(repo)}.git`, path);
      await opts.allowed?.();
      await executors(service).call(team, on, "project", call, CLONE_TIMEOUT_MS);
    }
    return path;
  };
  const makeFolder = async (name: string): Promise<string> => {
    const { projectsRoot, cloneRoot } = await getScan();
    const path = `${(projectsRoot ?? cloneRoot).replace(/\/+$/, "")}/${name}`;
    const make = async (at: string): Promise<string> => {
      await opts.allowed?.();
      const made = await executors(service).call(team, on, "project", { op: "folder_make", path: at, gitInit: false, dryRun: false }, SCAN_TIMEOUT_MS);
      if (made.kind !== "folder") throw new Error(`node ${on} didn't return folder path`);
      return made.path;
    };
    return await make(path).catch((error: unknown) => {
      // The one from before this computer left the team and joined again: what is in it stays as it is.
      if (error instanceof ExecutorError && error.extra.nodeMessage?.includes(FOLDER_NOT_EMPTY)) return make(`${path}-${randomBytes(3).toString("hex")}`);
      throw error;
    });
  };
  /** Recorded before the node hears of the project, so its word on it never makes a bot of it. */
  const checkout = (tx: Tx, repo: string, projectId: string, path: string, ms: number) =>
    tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
      values (${r.machineId}, ${r.projectId}, ${on}, ${repo}, ${projectId}, ${path}, ${ms})
      on conflict (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name)
      do update set node_project_id = excluded.node_project_id, workspace_root = excluded.workspace_root,
        updated_ms = case when project_checkouts.node_project_id = excluded.node_project_id then greatest(project_checkouts.updated_ms, excluded.updated_ms) else excluded.updated_ms end`;
  const checkedOut = (repo: string, projectId: string, path: string, ms: number) => service.db.transaction(team, (tx) => checkout(tx, repo, projectId, path, ms));
  const register = (projectId: string, title: string, workspaceRoot: string) =>
    executors(service).call(team, on, "project", { op: "project_upsert", projectId, title, workspaceRoot }, READ_TIMEOUT_MS);

  /**
   * Puts the repo `x` on no host, added to the bot, on `on` as it is kept. The folder it has there is used while nothing
   * newer is kept, and nothing is ever laid over it. Else the newest copy of its files and its whole Git history go into
   * a new folder, which takes its place only once both are in: a try that fails changes nothing, and the next goes on
   * with that folder. The folder before stays as it is: the lead is told of it, and a removal names it (`earlierFolders`).
   */
  const putBack = async ({ name, ref, history }: (typeof info.added)[number]): Promise<void> => {
    const { projectId } = ref;
    const newest = (await newestFolderCopies(service, team, projectId))[0];
    // Files kept before the history aren't those of its last commit, which the history brings itself.
    const files = newest && newest.packedMs >= (history?.packedMs ?? 0) ? newest : undefined;
    const kept = Math.max(files?.packedMs ?? 0, history?.packedMs ?? 0);
    /** Its folder there, of whichever bot, and how new it is; its original one has no time. */
    const folderThere = async (tx: Tx): Promise<{ path: string; title: string; since?: number } | undefined> => {
      if (original) {
        const [row] = await tx<{ path: string | null; title: string | null }[]>`select data ->> 'workspaceRoot' as path, data ->> 'title' as title from projects
          where machine_id = ${on} and project_id = ${projectId}`;
        return row?.path ? { path: row.path, title: row.title ?? name } : undefined;
      }
      const [row] = await forEveryBot(tx, "the node knows one folder of a repo, whosever bot has it", () => tx<{ path: string; since: string }[]>`select workspace_root as path, updated_ms as since from project_checkouts
        where run_machine_id = ${on} and node_project_id = ${projectId} and updated_ms > 0 order by updated_ms desc limit 1`.execute());
      return row && { path: row.path, title: name, since: Number(row.since) };
    };
    const behind = async (at: { path: string; since?: number }) =>
      (files !== undefined && files.from !== on && (at.since === undefined ? files.laidOn !== on : files.packedMs > at.since)) ||
      (history !== undefined && history.from !== on && !(await hasHistory(service, team, projectId, history, on, at.path)));

    const before = await service.db.transaction(team, folderThere);
    if (original && !before) return;
    if (before && (!info.caps.includes(CAP_FOLDER_MAKE) || !info.caps.includes(CAP_FOLDER_RESTORE) || !(await behind(before)))) {
      if (before.since !== undefined) await checkedOut(name, projectId, before.path, before.since);
      await register(projectId, before.title, before.path);
      return;
    }

    const making = besideAt(projectId, "new", on, `${r.machineId}/${r.projectId}`);
    const [row] = await service.db.transaction(team, (tx) => tx<{ copies: { path: string; kept: number }[] }[]>`select copies from hosted_copies where at = ${making}`);
    const begun = row?.copies.find((x) => x.kept === kept)?.path;
    // Its own name each time: another bot with the repo may be putting it back there too.
    const path = begun ?? (await makeFolder(`${slugOr(name, "repo")}-${randomBytes(4).toString("hex")}`));
    if (!begun) {
      await service.db.transaction(team, (tx) => tx`insert into hosted_copies (at, copies) values (${making}, ${[{ path, kept }]})
        on conflict (team_id, at) do update set copies = excluded.copies`);
    }
    // The history goes in last, so all of it is there when only the answer to that was lost.
    if (!(begun && history && (await hasHistory(service, team, projectId, history, on, path)))) {
      await opts.allowed?.();
      if (files && (await restoreFolderToNode(service, team, projectId, on, path, true)) !== "restored") throw new Error(`folder_restore failed for ${projectId} on ${on}`);
      if (history) {
        await opts.allowed?.();
        await restoreHistory(service, team, projectId, history, on, path);
      }
    }
    const at = await service.db.transaction(team, async (tx) => {
      await tx`select 1 from projects where machine_id = ${ref.machineId} and project_id = ${projectId} for update`;
      await tx`delete from hosted_copies where at = ${making}`;
      // Another bot's try ended meanwhile: its agents work there by now.
      const now = await folderThere(tx);
      const theirs = now !== undefined && now.path !== before?.path;
      const since = theirs ? now.since : Math.max(service.clock.now(), kept);
      const to = theirs ? now.path : path;
      if (!original) await checkout(tx, name, projectId, to, since ?? 0);
      if (theirs) return to;
      if (before) await tx`insert into hosted_copies (at, copies) values (${besideAt(projectId, "old", on, before.path)}, ${[{ path: before.path }]}) on conflict do nothing`;
      // Of every bot that has the repo: the node knows one folder of it.
      await forEveryBot(tx, "the node knows one folder of a repo, whosever bot has it", () =>
        tx`update project_checkouts set workspace_root = ${path}, updated_ms = ${since ?? 0} where run_machine_id = ${on} and node_project_id = ${projectId}`.execute());
      if (original) await tx`update projects set data = jsonb_set(data, '{workspaceRoot}', to_jsonb(${path}::text)) where machine_id = ${on} and project_id = ${projectId}`;
      return to;
    });
    await register(projectId, before?.title ?? name, at);
    // Last: cut off before the node has the folder, the next start does all of it again.
    if (original && files) await laid(service, team, files, on);
  };

  // The bot's original machine: its folder and project are there already, and so are its added repos'.
  if (original) {
    if (!ownSlug && info.workspaceRoot) await back(info.workspaceRoot);
    for (const x of info.added) await putBack(x);
    return undefined;
  }

  let dest: string;

  if (info.existing) {
    dest = info.existing.workspaceRoot;
  } else {
    const name = `${slugOr(info.title, "bot")}-${shortOf(r.projectId, "bot")}`;
    dest = ownSlug ? await cloned(r.projectId, ownSlug, name) : await makeFolder(name);
    // Recorded at once, as not set up yet, so retries reuse `dest`.
    await checkedOut("", r.projectId, dest, 0);
  }

  if (!ownSlug) await back(dest, info.existing?.updatedMs ?? 0);
  else if (!info.existing?.updatedMs) await setUp(service, team, r, on, service.clock.now());

  // Always run `project_upsert` idempotently so retries after a transient `project_upsert` failure complete registration.
  await register(r.projectId, info.title, dest);

  // Clone and register any additional GitHub repos attached to the bot (idempotent on retry).
  if (info.caps.includes(CAP_REPOS)) {
    for (const extra of info.botRepos) {
      if (extra.checkout.projectId === r.projectId) continue;
      const extraSlug = githubRepoOfKey(extra.repoKey);
      if (!extraSlug) continue;
      let extraDest = info.existingExtras.get(`${extra.name}\n${extra.checkout.projectId}`);
      if (!extraDest) {
        extraDest = await cloned(extra.checkout.projectId, extraSlug, `${slugOr(extra.name, "repo")}-${shortOf(extra.checkout.projectId, "repo")}`);
        await checkedOut(extra.name, extra.checkout.projectId, extraDest, service.clock.now());
      }
      await register(extra.checkout.projectId, extra.name, extraDest);
    }
  }

  // And put back those on no host.
  if (info.caps.includes(CAP_FOLDER_MAKE)) for (const x of info.added) await putBack(x);

  return dest;
}
