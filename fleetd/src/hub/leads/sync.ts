// Workspace-side sync for bots moving across machines (decision leads.no-home-machine):
// - Masked Claude conversation copy (`session_copy` / `session_restore`) synced after each lead turn to disk
//   (`<hubHome>/lead-copies/...`, with an in-memory map for tests with no home).
// - No-repo bot folder files (`folder_copy` / `folder_restore`) synced after each lead turn to disk
//   (`<hubHome>/bot-folders/...`).
// - Target machine preparation: fresh clones of the bot's repos, or folder creation + folder restore for no-repo bots,
//   plus `project_upsert` and vault variable delivery.
// - Orphan lead cleanup: stops displaced lead threads on machines that reconnect so at most one lead holds a bot.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isConnectionModel } from "../../shared/connections.ts";
import type { MachineId, ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import { FOLDER_COPY_PIECE } from "../../shared/folder_copy.ts";
import { sameRemote } from "../../shared/git_host.ts";
import { CAP_FOLDER_COPY, CAP_FOLDER_RESTORE, CAP_SESSION_COPY, CAP_SESSION_RESTORE } from "../../shared/node_link.ts";
import { FOLDER_NOT_EMPTY, NOTHING_PUSHED, type RepoFacts } from "../../shared/sessions.ts";
import { isDatabase, SESSION_COPY_PIECE } from "../../shared/session_copy.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { ExecutorError, executors, newUuid, READ_TIMEOUT_MS, STOP_TIMEOUT_MS } from "../executor/index.ts";
import { projectUpsert } from "../executor/projects.ts";
import { link } from "../link/server.ts";
import { projectDirName } from "../memory/index.ts";
import { providerOf } from "../model_accounts/index.ts";
import { slugOr } from "../projects/adding.ts";
import { folderMake, repoClone, repoInspect, repoScan } from "../projects/discover.ts";
import * as repos from "../repos/store.ts";
import { store } from "../store/hub_store.ts";
import { deliveries } from "../vault/deliver.ts";
import { gitOk, nodeGit } from "../work/bind.ts";
import { LeadRecords } from "./records.ts";
import { recoveryExpired } from "./stalled.ts";

const COPY_TIMEOUT_MS = 120_000;

const botKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

/** In-memory byte fallback for hubs with `config.home === ""` (unit tests). */
type MemoryCopies = { transcripts: Map<string, Uint8Array>; folders: Map<string, Uint8Array>; syncing: Map<string, Promise<void>> };
const memoryCopies = (hub: Hub): MemoryCopies =>
  hub.area<MemoryCopies>("lead_sync_store", () => ({
    transcripts: new Map(),
    folders: new Map(),
    syncing: new Map(),
  }));

function transcriptFile(hub: Hub, r: ProjectRef): string | undefined {
  if (hub.config.home === "") return undefined;
  return join(hub.config.home, "lead-copies", r.machineId, projectDirName(r), "transcript.jsonl");
}

function folderFile(hub: Hub, r: ProjectRef): string | undefined {
  if (hub.config.home === "") return undefined;
  return join(hub.config.home, "bot-folders", r.machineId, projectDirName(r), "folder.tar");
}

function writeBytesAtomic(file: string, bytes: Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function readTranscriptCopy(hub: Hub, r: ProjectRef): Uint8Array | undefined {
  const file = transcriptFile(hub, r);
  if (file === undefined) return memoryCopies(hub).transcripts.get(botKey(r));
  try {
    return new Uint8Array(readFileSync(file));
  } catch {
    return undefined;
  }
}

function writeTranscriptCopy(hub: Hub, r: ProjectRef, bytes: Uint8Array): void {
  const file = transcriptFile(hub, r);
  if (file === undefined) {
    memoryCopies(hub).transcripts.set(botKey(r), bytes);
    return;
  }
  writeBytesAtomic(file, bytes);
}

export function readFolderCopy(hub: Hub, r: ProjectRef): { bytes: Uint8Array; sha256: string } | undefined {
  const row = hub.db.conn
    .query<{ sha256: string }, [string, string]>("SELECT sha256 FROM bot_folder_copies WHERE machine_id = ? AND project_id = ?")
    .get(r.machineId, r.projectId);
  if (!row) return undefined;
  const file = folderFile(hub, r);
  let bytes: Uint8Array | undefined;
  if (file === undefined) {
    bytes = memoryCopies(hub).folders.get(botKey(r));
  } else {
    try {
      bytes = new Uint8Array(readFileSync(file));
    } catch {
      bytes = undefined;
    }
  }
  return bytes !== undefined ? { bytes, sha256: row.sha256 } : undefined;
}

function writeFolderCopy(hub: Hub, r: ProjectRef, bytes: Uint8Array): void {
  const file = folderFile(hub, r);
  if (file === undefined) {
    memoryCopies(hub).folders.set(botKey(r), bytes);
    return;
  }
  writeBytesAtomic(file, bytes);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Pulls the masked transcript (Claude's, or OpenCode's database) of `thread` into the workspace's copy (`session_copy`). */
export async function syncLeadTranscript(hub: Hub, bot: ProjectRef, thread: ThreadRef): Promise<boolean> {
  if (!executors(hub).isConnected(thread.machineId) || !link(hub).can(thread.machineId, CAP_SESSION_COPY)) return false;
  // A session on another provider's model (OpenAI, Antigravity, Grok) keeps no transcript to copy.
  if (providerOf(store(hub).threadGet(thread)?.thread.model)) return false;
  const existing = hub.db.conn
    .query<{ thread_id: string; thread_machine: string; offset: number; sha256: string }, [string, string]>(
      "SELECT thread_id, thread_machine, offset, sha256 FROM lead_transcript_copies WHERE machine_id = ? AND project_id = ?",
    )
    .get(bot.machineId, bot.projectId);
  let heldBytes =
    existing && existing.thread_id === thread.threadId && existing.thread_machine === thread.machineId
      ? readTranscriptCopy(hub, bot)
      : undefined;
  let offset = heldBytes !== undefined && existing ? Math.min(existing.offset, heldBytes.length) : 0;
  let sha256 = heldBytes !== undefined && existing && offset === existing.offset ? existing.sha256 : undefined;
  let changed = false;

  for (let steps = 0; steps < 256; steps++) {
    const out = await executors(hub).call(
      thread.machineId,
      "read",
      {
        op: "session_copy",
        sessionId: thread.threadId,
        ...(sha256 !== undefined ? { offset, sha256 } : {}),
      },
      COPY_TIMEOUT_MS,
    );
    if (out.kind !== "session_copy") return changed;
    const chunk = out.dataB64 ? new Uint8Array(Buffer.from(out.dataB64, "base64")) : new Uint8Array(0);
    if (out.offset === 0) {
      heldBytes = chunk;
    } else if (heldBytes !== undefined && out.offset <= heldBytes.length) {
      heldBytes = concatBytes([heldBytes.subarray(0, out.offset), chunk]);
    } else {
      // Unexpected gap: start over cleanly from 0 on next turn.
      return changed;
    }
    offset = out.offset + chunk.length;
    sha256 = out.sha256;
    if (chunk.length > 0 || out.offset === 0) changed = true;
    if (!out.more) {
      if (heldBytes !== undefined && heldBytes.length > 0) {
        writeTranscriptCopy(hub, bot, heldBytes);
        hub.db.conn
          .query(
            `INSERT INTO lead_transcript_copies (machine_id, project_id, thread_id, thread_machine, offset, size, sha256, updated_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT (machine_id, project_id) DO UPDATE SET
               thread_id = excluded.thread_id, thread_machine = excluded.thread_machine,
               offset = excluded.offset, size = excluded.size, sha256 = excluded.sha256, updated_ms = excluded.updated_ms`,
          )
          .run(bot.machineId, bot.projectId, thread.threadId, thread.machineId, offset, out.size, out.sha256, hub.clock.now());
      }
      return changed;
    }
  }
  return changed;
}

/** Pulls a no-repo bot's folder archive into the workspace (`folder_copy`), skipping transfer if unchanged. */
export async function syncBotFolder(hub: Hub, bot: ProjectRef, runMachine: MachineId, nodeProjectId: string): Promise<boolean> {
  if (repos.of(hub.db.conn, bot).length > 0) return false;
  if (!executors(hub).isConnected(runMachine) || !link(hub).can(runMachine, CAP_FOLDER_COPY)) return false;
  const heldRow = hub.db.conn
    .query<{ sha256: string }, [string, string]>("SELECT sha256 FROM bot_folder_copies WHERE machine_id = ? AND project_id = ?")
    .get(bot.machineId, bot.projectId);
  const heldSha = heldRow?.sha256;
  const parts: Uint8Array[] = [];
  let offset: number | undefined;
  let currentSha = heldSha;

  for (let steps = 0; steps < 256; steps++) {
    const out = await executors(hub).call(
      runMachine,
      "read",
      {
        op: "folder_copy",
        projectId: nodeProjectId,
        ...(offset !== undefined ? { offset } : {}),
        ...(currentSha !== undefined ? { sha256: currentSha } : {}),
      },
      COPY_TIMEOUT_MS,
    );
    if (out.kind !== "folder_copy") return false;
    if (steps === 0 && heldSha !== undefined && out.sha256 === heldSha && out.dataB64 === "" && !out.more) {
      // Unchanged on disk: skip write.
      return false;
    }
    if (out.offset === 0) parts.length = 0;
    const chunk = out.dataB64 ? new Uint8Array(Buffer.from(out.dataB64, "base64")) : new Uint8Array(0);
    parts.push(chunk);
    offset = out.offset + chunk.length;
    currentSha = out.sha256;
    if (!out.more) {
      const whole = concatBytes(parts);
      writeFolderCopy(hub, bot, whole);
      hub.db.conn
        .query(
          `INSERT INTO bot_folder_copies (machine_id, project_id, sha256, size, updated_ms)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (machine_id, project_id) DO UPDATE SET
             sha256 = excluded.sha256, size = excluded.size, updated_ms = excluded.updated_ms`,
        )
        .run(bot.machineId, bot.projectId, out.sha256, out.size, hub.clock.now());
      return true;
    }
  }
  return false;
}

/** Syncs the lead's masked transcript and (for no-repo bots) folder files at the end of a turn; serialized per bot. */
export async function syncAfterTurn(hub: Hub, bot: ProjectRef, thread: ThreadRef): Promise<void> {
  const mem = memoryCopies(hub);
  const key = botKey(bot);
  const prev = mem.syncing.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      try {
        await syncLeadTranscript(hub, bot, thread);
      } catch (error) {
        console.info(`leads: transcript copy for ${bot.projectId} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      const checkout = store(hub).checkoutGet(bot, thread.machineId, "");
      const nodeProjectId = checkout?.nodeProjectId ?? bot.projectId;
      try {
        await syncBotFolder(hub, bot, thread.machineId, nodeProjectId);
      } catch (error) {
        console.info(`leads: folder copy for ${bot.projectId} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  mem.syncing.set(key, next);
  try {
    await next;
  } finally {
    if (mem.syncing.get(key) === next) mem.syncing.delete(key);
  }
}

/** Streams the workspace's saved masked transcript copy onto `targetMachine` for `sessionId` (`session_restore`), which
 * starts on `model`; false when the copy is of a conversation that model's program doesn't read, or isn't that of
 * `from`, the session that moves: neither taken from it nor what it was started from. */
export async function restoreLeadTranscript(
  hub: Hub,
  bot: ProjectRef,
  targetMachine: MachineId,
  sessionId: string,
  model: string,
  from: string | undefined,
): Promise<boolean> {
  if (!link(hub).can(targetMachine, CAP_SESSION_RESTORE)) return false;
  const copy = hub.db.conn
    .query<{ thread_id: string }, [string, string]>("SELECT thread_id FROM lead_transcript_copies WHERE machine_id = ? AND project_id = ?")
    .get(bot.machineId, bot.projectId);
  if (!copy || from === undefined || (copy.thread_id !== from && !startedRestored(hub, bot, from))) return false;
  const bytes = readTranscriptCopy(hub, bot);
  if (!bytes || bytes.length === 0 || providerOf(model) || isDatabase(bytes) !== isConnectionModel(model)) return false;
  for (let offset = 0; offset < bytes.length; offset += SESSION_COPY_PIECE) {
    const slice = bytes.subarray(offset, Math.min(offset + SESSION_COPY_PIECE, bytes.length));
    await executors(hub).call(
      targetMachine,
      "project",
      { op: "session_restore", sessionId, offset, dataB64: Buffer.from(slice).toString("base64") },
      COPY_TIMEOUT_MS,
    );
  }
  return true;
}

/** Whether the bot's lead session was started from the saved copy, whichever session the copy is still noted as. */
function startedRestored(hub: Hub, bot: ProjectRef, threadId: string): boolean {
  return hub.db.conn
    .query(
      `SELECT 1 FROM events WHERE type = 'lead.started' AND machine_id = ? AND json_extract(data, '$.projectId') = ?
         AND json_extract(data, '$.threadId') = ? AND json_extract(data, '$.data.restored')`,
    )
    .get(bot.machineId, bot.projectId, threadId) !== null;
}

/** The saved copy is `thread`'s now: that session was started from it. */
export function transcriptRestored(hub: Hub, bot: ProjectRef, thread: ThreadRef): void {
  hub.db.conn
    .query("UPDATE lead_transcript_copies SET thread_id = ?, thread_machine = ? WHERE machine_id = ? AND project_id = ?")
    .run(thread.threadId, thread.machineId, bot.machineId, bot.projectId);
}

/** Streams the workspace's saved no-repo folder archive onto `targetMachine` at `destPath` (`folder_restore`). */
export async function restoreBotFolder(
  hub: Hub,
  bot: ProjectRef,
  targetMachine: MachineId,
  nodeProjectId: string,
  destPath: string,
): Promise<boolean> {
  if (!link(hub).can(targetMachine, CAP_FOLDER_RESTORE)) return false;
  const saved = readFolderCopy(hub, bot);
  if (!saved) return false;
  const { bytes, sha256 } = saved;
  if (bytes.length === 0) {
    await executors(hub).call(
      targetMachine,
      "project",
      { op: "folder_restore", projectId: nodeProjectId, path: destPath, offset: 0, sha256, dataB64: "", more: false },
      COPY_TIMEOUT_MS,
    );
    return true;
  }
  for (let offset = 0; offset < bytes.length; offset += FOLDER_COPY_PIECE) {
    const end = Math.min(offset + FOLDER_COPY_PIECE, bytes.length);
    const slice = bytes.subarray(offset, end);
    await executors(hub).call(
      targetMachine,
      "project",
      {
        op: "folder_restore",
        projectId: nodeProjectId,
        path: destPath,
        offset,
        sha256,
        dataB64: Buffer.from(slice).toString("base64"),
        more: end < bytes.length,
      },
      COPY_TIMEOUT_MS,
    );
  }
  return true;
}

/** A repo of the bot no other machine can clone: its code is only in its own checkout. */
export function uncloneable(hub: Hub, bot: ProjectRef): repos.RepoRemote | undefined {
  return repos.remotesOf(hub.db.conn, bot).find((r) => repos.cloneUrlOf(r) === undefined);
}

/**
 * Prepares `targetMachine` to run `bot`'s lead:
 * - The bot's own folder: a fresh clone of its own repo, else a folder with its synced files, registered via `project_upsert`.
 * - Its other repos: each cloned fresh onto `targetMachine` if not already checked out there, and registered alike.
 * - A folder there is used only while it has the bot's current repo checked out (`codeIn`), else it stays as it is, beside a new clone.
 * - Reconciles the bot's vault environment onto `targetMachine`.
 * Each copy is recorded as the bot's before its machine registers it: the machine's report of a project the hub knows
 * no bot for makes it a bot of its own, whose folder then refuses the moved lead's calls.
 */
export async function prepareBotOnMachine(
  hub: Hub,
  bot: ProjectRef,
  targetMachine: MachineId,
  opts: { refreshFolder?: boolean } = {},
): Promise<{ nodeProjectId: string; workspaceRoot: string; noRepo: boolean }> {
  const s = store(hub);
  const project = s.projectGet(bot);
  if (!project) throw new Error(`unknown bot ${bot.machineId}/${bot.projectId}`);
  const botRepos = repos.remotesOf(hub.db.conn, bot);
  const noRepo = botRepos.length === 0;
  const existing = s.checkoutGet(bot, targetMachine, "");
  // If the bot is still on its original machine and hasn't recorded a separate checkout row yet, its original path is valid.
  const originalOnSame =
    !existing && targetMachine === bot.machineId && project.workspaceRoot
      ? { nodeProjectId: bot.projectId, workspaceRoot: project.workspaceRoot }
      : undefined;

  let dir = existing?.workspaceRoot ?? originalOnSame?.workspaceRoot;
  let nodeProjectId = existing?.nodeProjectId ?? bot.projectId;
  let scanCache: { cloneRoot: string; projectsRoot?: string } | undefined;
  const scan = async () => {
    scanCache ??= await repoScan(hub, targetMachine);
    return scanCache;
  };
  const suffix = bot.projectId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "bot";
  const slug = `${slugOr(project.title, "bot")}-${suffix}`;

  /**
   * What `folder` there has checked out, read from the folder itself: a clone that worked, or a folder recorded for the
   * bot, says nothing of what is in it now.
   */
  const codeIn = async (folder: string, answered?: RepoFacts): Promise<{ remotes: string[]; checkedOut: boolean }> => {
    const { exists, isGit, remote, origin, checkedOut } = answered ?? (await repoInspect(hub, targetMachine, folder));
    if (!exists || !isGit) return { remotes: [], checkedOut: false };
    const remotes = [origin, remote].filter((r) => r !== undefined);
    if (checkedOut !== undefined) return { remotes, checkedOut };
    // A node from before those facts: the hub asks git there.
    const [configured, head] = await Promise.all(
      [["config", "--get-all", "remote.origin.url"], ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]].map((args) => nodeGit(hub).git(targetMachine, folder, args)),
    );
    if (!configured || !head || configured.code === null || head.code === null) throw new Error(`fleetd there couldn't check ${folder}`);
    return { remotes: gitOk(configured) ? [configured.out.split("\n")[0]!.trim(), ...remotes] : remotes, checkedOut: gitOk(head) };
  };
  /** The folder there with `repo`'s code: `have`, when it still has it, else a fresh clone beside it. */
  const codeOf = async (repo: repos.RepoRemote, have: string | undefined, folder: string): Promise<string> => {
    const url = repos.cloneUrlOf(repo);
    if (!url && have) return have;
    // Never an empty repo in its place: placement keeps such a bot where its code is (`uncloneable`).
    if (!url) throw new Error(`the bot's repo ${repo.name} has no remote to clone it from`);
    if (have) {
      const { remotes, checkedOut } = await codeIn(have);
      if (checkedOut && remotes.some((r) => sameRemote(r, url))) return have;
    }
    const to = `${(await scan()).cloneRoot.replace(/\/+$/, "")}/${folder}`;
    const clone = async (from: string, dest: string) => ({ dest, facts: await repoClone(hub, targetMachine, `move:${newUuid()}`, from, dest, true) });
    // Retry with a unique directory name in case an earlier attempt left a folder behind.
    const beside = (from: string) => clone(from, `${to}-${newUuid().slice(0, 6)}`);
    let cloned = clone(url, to).catch(() => beside(url));
    const used = repo.remoteUsed !== undefined && sameRemote(repo.remoteUsed, url) ? repo.remoteUsed : undefined;
    for (const other of new Set([used, repos.otherTransport(url)])) {
      if (other !== undefined && other !== url) cloned = cloned.catch((error) => beside(other).catch(() => Promise.reject(error)));
    }
    const { dest, facts } = await cloned;
    if (!(await codeIn(dest, facts)).checkedOut) throw new Error(NOTHING_PUSHED);
    return dest;
  };

  const ownRepo = botRepos.find((r) => r.isOwn);
  if (ownRepo) {
    if (!dir || targetMachine !== ownRepo.machineId) dir = await codeOf(ownRepo, dir, slug);
  } else {
    if (!dir) {
      const scanned = await scan();
      dir = `${(scanned.projectsRoot ?? scanned.cloneRoot).replace(/\/+$/, "")}/${slug}`;
    }
    if (targetMachine !== bot.machineId) {
      try {
        dir = await folderMake(hub, targetMachine, dir, false, false);
      } catch (error) {
        // One that holds files is the bot's from before.
        if (!(error instanceof ExecutorError && error.extra.nodeMessage?.includes(FOLDER_NOT_EMPTY))) throw error;
      }
    }
    // A failure fails the move: the lead never starts without its files, which its next turn would save over the copy.
    // Once the bot has repos its folder isn't saved any more, so the old copy goes only into a new folder.
    if (opts.refreshFolder !== false && (noRepo || !existing)) await restoreBotFolder(hub, bot, targetMachine, nodeProjectId, dir);
  }
  s.checkoutUpsert(bot, targetMachine, nodeProjectId, dir, "", hub.clock.now());
  await projectUpsert(hub, targetMachine, nodeProjectId, project.title, dir);

  for (const repo of botRepos) {
    if (repo === ownRepo || repo.machineId === targetMachine) continue;
    const have = s.checkoutGet(bot, targetMachine, repo.name);
    if (!have && !repos.cloneUrlOf(repo)) continue;
    const root = await codeOf(repo, have?.workspaceRoot, `${slug}-${slugOr(repo.name, "repo")}`);
    const id = have?.nodeProjectId ?? newUuid();
    // Registered again when recorded: the machine may have refused it the last time.
    s.checkoutUpsert(bot, targetMachine, id, root, repo.name, hub.clock.now());
    await projectUpsert(hub, targetMachine, id, repo.name, root);
  }

  // Deliver the bot's vault environment variables onto the target machine before launching the lead.
  await deliveries(hub)
    .reconcile(targetMachine)
    .catch((error) => console.warn(`leads: vault sync onto ${targetMachine} failed:`, error));

  return { nodeProjectId, workspaceRoot: dir, noRepo };
}

/** Stops every displaced lead thread recorded for `machineId` so two leads can never run for one bot. */
export async function stopOrphans(hub: Hub, machineId: MachineId): Promise<void> {
  if (!executors(hub).isConnected(machineId)) return;
  const records = new LeadRecords(hub.db);
  for (const orphan of records.orphansOn(machineId)) {
    try {
      await executors(hub).call(machineId, "stop", { op: "stop", sessionId: orphan.threadId, removeWorktree: false, superseded: true }, STOP_TIMEOUT_MS);
      records.orphanDrop(machineId, orphan.threadId);
    } catch (error) {
      if (error instanceof ExecutorError && (error.kind === "thread_not_found" || error.kind === "node_failed")) {
        records.orphanDrop(machineId, orphan.threadId);
      } else if (error instanceof ExecutorError && error.kind === "not_connected") {
        return;
      } else {
        console.warn(`leads: could not stop displaced thread ${orphan.threadId} on ${machineId}:`, error);
      }
    }
  }
}

/** Cancels any pending offline queued writes for `thread` and returns any rescued chat message ids (`chat:<msgId>`). */
export function drainQueuedChatWrites(hub: Hub, thread: ThreadRef, switching = false): string[] {
  const rows = hub.db.all<{ sent_ms: number | null; client_request_id: string }>(
    "SELECT sent_ms, client_request_id FROM queued_writes WHERE machine_id = ? AND thread_id = ? ORDER BY write_id",
    [thread.machineId, thread.threadId],
  );
  if (rows.length === 0) return [];
  // Keep uncertain chat sends fenced until the new session commits. A lost acknowledgment is not proof
  // the old machine ever received them. Keep unhanded wakes and steers for activateLead as well, and a request that
  // waits for its own turn (own_turn.ts).
  hub.db.transaction(() => {
    const dropped = hub.db.all<{ sent_ms: number | null; client_request_id: string }>(
      `DELETE FROM queued_writes WHERE machine_id = ? AND thread_id = ? AND (
        ? = 0 OR client_request_id LIKE 'fleetd-handoff:%' OR
        CASE WHEN client_request_id LIKE 'chat:%:again:own%' THEN 0 WHEN client_request_id LIKE 'chat:%' THEN sent_ms IS NULL ELSE sent_ms IS NOT NULL END)
       RETURNING sent_ms, client_request_id`, [thread.machineId, thread.threadId, switching ? 1 : 0]);
    for (const row of dropped) if (row.sent_ms === null) recoveryExpired(hub, row.client_request_id);
  });
  const held: string[] = [];
  for (const row of rows) {
    const id = /^chat:(m[0-9]+)$/.exec(row.client_request_id)?.[1];
    if (!id) continue;
    if (!switching || row.sent_ms === null) held.push(id);
    else {
      // A handed send may already have run. Reconcile it against the final session snapshot, not via a second
      // delivery. This also covers a hub exit between enqueue and the chat clearing its held bit.
      const message = chat(hub).byId(id);
      if (message) chat(hub).release(chat(hub).setWaitingOn(message, undefined));
    }
  }
  return held;
}

export { READ_TIMEOUT_MS };
