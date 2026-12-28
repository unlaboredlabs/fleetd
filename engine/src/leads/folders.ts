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
import { createHash } from "node:crypto";
import type { ProjectRef } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { FOLDER_COPY_MAX_BYTES, FOLDER_COPY_PIECE } from "fleetd/shared/folder_copy";
import { CAP_FOLDER_COPY, CAP_FOLDER_MAKE, CAP_FOLDER_RESTORE, CAP_GIT_HISTORY, CAP_REPOS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall } from "fleetd/shared/sessions";
import { failure, type Job, outsideJob, type Service, type Tx } from "../area.ts";
import { objects } from "../artifacts/objects.ts";
import { machineLink } from "../link/area.ts";
import { cloneCall, CLONE_TIMEOUT_MS, SCAN_TIMEOUT_MS } from "../projects/discover.ts";
import { stillKept } from "../projects/erase.ts";
import { projectGet, repos } from "../projects/store.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { botAt, folderPieces, genOf, KEEP, sweep, takePieces } from "./folder_copies.ts";
import { hasHistory, restoreHistory } from "./history.ts";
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

/** The bot's folder on `on`, kept as its newest copy; nothing moves when it is the one of `prevSha256`. Throws why it couldn't be. */
export async function pullFolder(service: Service, team: string, r: ProjectRef, on: string, prevSha256: string | undefined): Promise<void> {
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
  if (first.dataB64 === "" && !first.more && prevSha256 !== undefined && first.sha256 === prevSha256) return;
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
 * are recorded before the history goes in. A new folder is recorded only once it has both: until then no bot worked
 * there. So a run after one cut off, or whose answer was lost, ends as one clean run does.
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
  const fresh = since === 0;
  const missing = wanted && !(await hasHistory(service, team, r.projectId, wanted, on, dest)) ? wanted : undefined;
  if (since === undefined && !opts.refreshFolder && !missing) return;

  const newest = (await newestFolderCopies(service, team, r.projectId))[0];
  let now = since;
  if (!newest) now = Math.max(since ?? 0, service.clock.now());
  else {
    // Of an own machine's copy that doesn't say where it was made, only a move knows it wasn't here.
    const elsewhere = newest.from === undefined ? opts.refreshFolder || newest.at.length === botAt(r.projectId).length : newest.from !== on;
    if (fresh || ((opts.refreshFolder || missing) && elsewhere && (since === undefined ? newest.laidOn !== on : newest.packedMs > since))) {
      await opts.allowed?.();
      // A `.git` made on fleetd's computers comes only into a new folder, where the kept history goes into it below.
      const outcome = await restoreFolderToNode(service, team, r.projectId, on, dest, opts.newestOnly, ownGit && !(fresh && missing));
      if (outcome === "restored") now = Math.max(service.clock.now(), newest.packedMs);
      // Throw so `leads.move` retries instead of silently starting in an empty folder.
      else if (outcome === "failed" && caps.includes(CAP_FOLDER_RESTORE)) throw new Error(`folder_restore failed for ${r.projectId} on ${on}`);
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
    await restoreHistory(service, team, r.projectId, missing, on, dest);
  }
  if (fresh) await record();
}

/**
 * Ensures bot `r`'s workspace and node project registration exist on own machine `on` before launching a lead there.
 * - For repo bots: clones fresh via `repo_clone` (if not already present) and registers via `project_upsert`.
 * - For no-repo bots: creates folder via `folder_make(gitInit: false)`, restores newest stored folder copy via
 *   `folder_restore` (only advancing `project_checkouts.updated_ms` when restore succeeds or there is no copy), and
 *   registers via `project_upsert`.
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
  opts: { refreshFolder?: boolean; newestOnly?: boolean; allowed?: () => Promise<void> } = {},
): Promise<string | undefined> {
  if (on === RUNNER_ID) return undefined;
  const info = await service.db.transaction(team, async (tx) => {
    const project = await projectGet(tx, r);
    const link = await machineLink(tx, on);
    if (!project || !link?.linked) return undefined;
    const botRepos = await repos.of(tx, r);
    const checkouts = await tx<{ repo_name: string; workspace_root: string; updated_ms: string }[]>`
      select repo_name, workspace_root, updated_ms from project_checkouts
      where bot_machine_id = ${r.machineId} and bot_project_id = ${r.projectId} and run_machine_id = ${on}`;
    const existing = checkouts.find((c) => c.repo_name === "");
    return {
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      caps: link.capabilities,
      botRepos,
      history: await keptHistory(tx, r),
      existing: existing ? { workspaceRoot: existing.workspace_root, updatedMs: Number(existing.updated_ms) } : undefined,
      existingExtras: new Map(checkouts.filter((c) => c.repo_name !== "").map((c) => [c.repo_name, c.workspace_root])),
    };
  });
  if (!info) return undefined;
  const ownRepo = info.botRepos.find((x) => x.checkout.projectId === r.projectId && githubRepoOfKey(x.repoKey) !== undefined);
  const ownSlug = githubRepoOfKey(ownRepo?.repoKey);

  const original = on === r.machineId;
  const { history } = info;
  // One made of the repo here has nothing to give it, unless the folder is new.
  const wanted = history && (history.from !== on || (!original && !info.existing?.updatedMs)) ? history : undefined;
  if (wanted && !info.caps.includes(CAP_GIT_HISTORY)) {
    throw new ToolError("invalid", `fleetd on ${on} is too old to put ${info.title}'s Git history back.`, `Update fleetd on ${on}, then try again.`);
  }
  const ownGit = history !== undefined || (original && info.botRepos.some((x) => x.checkout.projectId === r.projectId && x.repoKey === undefined));
  const back = (dest: string, since?: number) => bringBack(service, team, r, on, dest, { caps: info.caps, wanted, ownGit }, since, opts);
  // The bot's original machine: its folder and project are there already.
  if (original) {
    if (!ownSlug && info.workspaceRoot) await back(info.workspaceRoot);
    return undefined;
  }

  // Node doesn't advertise repo/folder setup capabilities (e.g. minimal unit test fake node): let launch proceed directly.
  if (!info.existing && (ownSlug ? !info.caps.includes(CAP_REPOS) : !info.caps.includes(CAP_FOLDER_MAKE))) return undefined;

  let scan: { cloneRoot: string; projectsRoot?: string; repos: { path: string }[] } | undefined;
  const getScan = async () => {
    if (scan) return scan;
    const out = await executors(service).call(team, on, "read", { op: "repo_scan" }, SCAN_TIMEOUT_MS);
    if (out.kind !== "repos") throw new Error(`node ${on} didn't return repo_scan`);
    scan = out;
    return out;
  };

  const clone = async (projectId: string, repo: string, path: string) => {
    const call = await cloneCall(service, team, on, `lead-place:${projectId}:${on}`, `${cloneUrl(repo)}.git`, path);
    await opts.allowed?.();
    await executors(service).call(team, on, "project", call, CLONE_TIMEOUT_MS);
  };

  let dest: string;

  if (info.existing) {
    dest = info.existing.workspaceRoot;
  } else {
    const scanned = await getScan();
    const slug = slugOr(info.title, "bot");
    const shortId = r.projectId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "bot";
    if (ownSlug) {
      dest = `${scanned.cloneRoot.replace(/\/+$/, "")}/${slug}-${shortId}`;
      const already = scanned.repos.some((sr) => sr.path.replace(/\/+$/, "") === dest);
      if (!already) await clone(r.projectId, ownSlug, dest);
    } else {
      const root = (scanned.projectsRoot ?? scanned.cloneRoot).replace(/\/+$/, "");
      await opts.allowed?.();
      const made = await executors(service).call(
        team,
        on,
        "project",
        { op: "folder_make", path: `${root}/${slug}-${shortId}`, gitInit: false, dryRun: false },
        SCAN_TIMEOUT_MS,
      );
      if (made.kind !== "folder") throw new Error(`node ${on} didn't return folder path`);
      dest = made.path;
    }
    // Record checkout immediately (updated_ms = 0) so retries reuse `dest` and `project_upserted` never duplicates the bot.
    await service.db.transaction(team, (tx) =>
      tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
        values (${r.machineId}, ${r.projectId}, ${on}, '', ${r.projectId}, ${dest}, 0)
        on conflict (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name)
        do update set node_project_id = excluded.node_project_id, workspace_root = excluded.workspace_root`,
    );
  }

  if (!ownSlug) await back(dest, info.existing?.updatedMs ?? 0);
  else if (!info.existing?.updatedMs) await setUp(service, team, r, on, service.clock.now());

  // Always run `project_upsert` idempotently so retries after a transient `project_upsert` failure complete registration.
  await executors(service).call(
    team,
    on,
    "project",
    { op: "project_upsert", projectId: r.projectId, title: info.title, workspaceRoot: dest },
    READ_TIMEOUT_MS,
  );

  // Clone and register any additional GitHub repos attached to the bot (idempotent on retry).
  if (info.caps.includes(CAP_REPOS)) {
    for (const extra of info.botRepos) {
      if (extra.checkout.projectId === r.projectId) continue;
      const extraSlug = githubRepoOfKey(extra.repoKey);
      if (!extraSlug) continue;
      let extraDest = info.existingExtras.get(extra.name);
      if (!extraDest) {
        const scanned = await getScan();
        const extraShort = extra.checkout.projectId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "repo";
        extraDest = `${scanned.cloneRoot.replace(/\/+$/, "")}/${slugOr(extra.name, "repo")}-${extraShort}`;
        if (!scanned.repos.some((sr) => sr.path.replace(/\/+$/, "") === extraDest)) {
          await clone(extra.checkout.projectId, extraSlug, extraDest);
        }
        await service.db.transaction(team, (tx) =>
          tx`insert into project_checkouts (bot_machine_id, bot_project_id, run_machine_id, repo_name, node_project_id, workspace_root, updated_ms)
            values (${r.machineId}, ${r.projectId}, ${on}, ${extra.name}, ${extra.checkout.projectId}, ${extraDest}, ${service.clock.now()})
            on conflict (team_id, bot_machine_id, bot_project_id, run_machine_id, repo_name)
            do update set node_project_id = excluded.node_project_id, workspace_root = excluded.workspace_root, updated_ms = excluded.updated_ms`,
        );
      }
      await executors(service).call(
        team,
        on,
        "project",
        { op: "project_upsert", projectId: extra.checkout.projectId, title: extra.name, workspaceRoot: extraDest },
        READ_TIMEOUT_MS,
      );
    }
  }

  return dest;
}
