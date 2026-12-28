// The Git history of a bot whose repo is on no GitHub, kept when its computer leaves the team (src/machines/bring.ts) and
// put back in the folder where the bot carries on (./folders.ts): the node's own Git bundle of it (fleetd's
// shared/history_copy.ts), in sealed pieces beside its folder's copies, counted toward the team's storage as they are.
import type { ProjectRef } from "fleetd/contracts";
import { HISTORY_MAX_BYTES, historySize } from "fleetd/shared/history_copy";
import type { Service, Tx } from "../area.ts";
import { objects, room } from "../artifacts/objects.ts";
import { CLONE_TIMEOUT_MS } from "../projects/discover.ts";
import { stillKept } from "../projects/erase.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { botAt, folderPieces, genOf, sweep, takePieces } from "./folder_copies.ts";

/** Where a bot's history is, in its team's objects and `hosted_copies`: one copy, the newest. */
export const botHistoryAt = (projectId: string) => [...botAt(projectId), "history"] as const;

type StoredHistory = { gen: string; packedMs: number; kind: "history"; inner: "."; parts: number; bytes: number; sha256: string; tips: string };

export async function historyGet(tx: Tx, projectId: string): Promise<StoredHistory | undefined> {
  const [row] = await tx<{ copies: StoredHistory[] }[]>`select copies from hosted_copies where at = ${botHistoryAt(projectId).join("/")}`;
  return row?.copies?.[0];
}

/** What the node says of a bundle past the size asked for, and of one another copy made anew or took first. */
const TOO_BIG = "is bigger than";
const START_OVER = "start it over";
const saidBy = (error: unknown): string => (error instanceof ExecutorError ? (error.extra.nodeMessage ?? "") : "");

const ask = async (service: Service, team: string, projectId: string, on: string, from: { maxBytes: number; tips?: string; offset?: number; sha256?: string }) => {
  const reply = await executors(service).call(team, on, "read", { op: "history_copy", projectId, ...from }, CLONE_TIMEOUT_MS);
  if (reply.kind !== "history_copy") throw new Error(`${on} answered ${reply.kind} for history_copy`);
  return reply;
};

/**
 * Keeps the history of the bot's repo as it is on `on`; nothing moves when it is the one kept. Answers whether anything
 * did, and what of the repo it can't hold (`left`, in words). Throws why it can't be kept.
 */
export async function pullHistory(service: Service, team: string, r: ProjectRef, on: string): Promise<{ moved: boolean; left?: string }> {
  const at = botHistoryAt(r.projectId);
  for (let tries = 1; ; tries++) {
    const packedMs = service.clock.now();
    const { held, free } = await service.db.transaction(team, async (tx) => ({ held: await historyGet(tx, r.projectId), free: await room(tx, team, packedMs) }));
    const maxBytes = Math.min(HISTORY_MAX_BYTES, free);
    const gen = genOf(packedMs);
    let first: Awaited<ReturnType<typeof ask>>;
    let parts: number;
    try {
      first = await ask(service, team, r.projectId, on, { maxBytes, ...(held ? { tips: held.tips } : {}) });
      const left = first.left ? { left: first.left } : {};
      if (first.size === 0) return { moved: false, ...left };
      if (first.size > maxBytes) throw new Error(`its Git history is bigger than ${historySize(maxBytes)}`);
      parts = await takePieces(service, team, at, gen, first, (offset, sha256) => ask(service, team, r.projectId, on, { maxBytes, offset, sha256 }));
    } catch (error) {
      // Another instance copies it too, and the node keeps one bundle of a bot: that one may be kept by now.
      if (tries < 3 && saidBy(error).includes(START_OVER)) continue;
      // The node knows the limit it was given, not that it is the team's storage.
      if (free < HISTORY_MAX_BYTES && saidBy(error).includes(TOO_BIG)) throw new Error(`${saidBy(error)}, all that is free in the workspace's storage`);
      throw error;
    }
    const copy: StoredHistory = { gen, packedMs, kind: "history", inner: ".", parts, bytes: first.size, sha256: first.sha256, tips: first.tips };
    const kept = await service.db.transaction(team, async (tx) => {
      if (!(await stillKept(tx, r))) return false;
      // One begun after this one is newer, whichever ends first.
      const rows = await tx`insert into hosted_copies (at, copies) values (${at.join("/")}, ${[copy]})
        on conflict (team_id, at) do update set copies = excluded.copies where (hosted_copies.copies #>> '{0,packedMs}')::bigint <= ${packedMs} returning at`;
      return rows.length > 0;
    });
    if (kept) await sweep(service, team, at, [copy], "leads");
    else await objects(service, team).deleteUnder([...at, "f", gen]).catch(() => 0);
    return { moved: true, ...(first.left ? { left: first.left } : {}) };
  }
}

/** Whether the bot's repo on `on` has Git history that isn't the one kept, or that can't be. */
export async function otherHistory(service: Service, team: string, projectId: string, on: string): Promise<boolean> {
  const held = await service.db.transaction(team, (tx) => historyGet(tx, projectId));
  try {
    // With no room for a bundle, the node answers only when there is nothing to send.
    return (await ask(service, team, projectId, on, { maxBytes: 0, ...(held ? { tips: held.tips } : {}) })).left !== undefined;
  } catch (error) {
    if (saidBy(error).includes(TOO_BIG)) return true;
    throw error;
  }
}

/**
 * Puts the bot's kept history `copy` into its folder `path` on `on`, whose files are there already, or into the repo
 * that folder has. Throws when it isn't there after, so the lead's start or move is tried again.
 */
export async function restoreHistory(service: Service, team: string, projectId: string, copy: StoredHistory, on: string, path: string, allowed?: () => Promise<void>): Promise<void> {
  const send = async (offset: number, piece: Uint8Array, more: boolean) => {
    const call = { op: "history_restore", projectId, path, offset, sha256: copy.sha256, dataB64: Buffer.from(piece).toString("base64"), more } as const;
    // The last piece has the node put the whole repo back.
    const out = await executors(service).call(team, on, "project", call, more ? READ_TIMEOUT_MS : CLONE_TIMEOUT_MS);
    return out.kind === "history_restore" && out.hasGit;
  };
  await allowed?.();
  if (await send(0, new Uint8Array(0), true)) return;
  let offset = 0;
  for await (const piece of folderPieces(service, team, { ...copy, at: botHistoryAt(projectId) })) {
    const more = offset + piece.length < copy.bytes;
    if ((await send(offset, piece, more)) !== !more) throw new Error(`the Git history of ${projectId} wasn't put back on ${on}`);
    offset += piece.length;
  }
}
