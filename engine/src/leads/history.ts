// The Git history of a bot whose repo is on no GitHub, kept when its computer leaves the team (src/machines/bring.ts) and
// put back in the folder where the bot carries on (./folders.ts): the node's own Git bundle of it (fleetd's
// shared/history_copy.ts), in sealed pieces beside its folder's copies, counted toward the team's storage as they are.
import type { ProjectRef } from "fleetd/contracts";
import { HISTORY_MAX_BYTES, historySize } from "fleetd/shared/history_copy";
import type { Service, Tx } from "../area.ts";
import { objects, room } from "../artifacts/objects.ts";
import { forEveryBot } from "../hidden.ts";
import { CLONE_TIMEOUT_MS } from "../projects/discover.ts";
import { stillKept } from "../projects/erase.ts";
import { ExecutorError, executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { folderPieces, genOf, sweep, takePieces } from "./folder_copies.ts";
import { botHistoryAt, historyGet, type StoredHistory } from "./kept_history.ts";

/** Where the bot's lead is or last was; of a repo added to bots, where one of theirs is that has it there. None with no
 * lead yet, or once its computer was removed. */
export const leadsAt = async (tx: Tx, r: ProjectRef): Promise<string[]> =>
  (await forEveryBot(tx, "a repo is at work where any bot's lead is", () => tx<{ at: string }[]>`
    select coalesce(thread_machine, machine_id) as at from leads where machine_id = ${r.machineId} and project_id = ${r.projectId}
    union select l.at from repos b
      join (select machine_id, project_id, coalesce(thread_machine, machine_id) as at from leads) l on l.machine_id = b.machine_id and l.project_id = b.project_id
      where b.checkout_machine_id = ${r.machineId} and b.checkout_project_id = ${r.projectId} and b.project_id <> ${r.projectId}
        and (l.at = ${r.machineId} or exists (select 1 from project_checkouts c
          where c.bot_machine_id = b.machine_id and c.bot_project_id = b.project_id and c.repo_name = b.name and c.run_machine_id = l.at))`.execute())
  ).map((x) => x.at);

/** Whether the bot works on `on` (`leadsAt`), with no lead yet the computer it was made on. */
export async function worksOn(tx: Tx, r: ProjectRef, on: string): Promise<boolean> {
  const at = await leadsAt(tx, r);
  return at.length > 0 ? at.includes(on) : r.machineId === on;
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
 * Keeps the history of the bot's repo as it is in `path` on `on`; nothing moves when it is the one kept. Answers whether
 * anything did, and what of the repo it can't hold (`left`, in words). Throws why it can't be kept.
 *
 * The one place that decides what may take the place of the kept copy: only the repo of the computer the bot works on,
 * and only one that has the kept copy's commits, as it was made from that repo or put into it. A repo the bot worked in
 * before is only compared: `other` when it has anything the kept copy may lack.
 */
export async function pullHistory(service: Service, team: string, r: ProjectRef, on: string, path?: string): Promise<{ moved: boolean; left?: string; other?: true }> {
  const at = botHistoryAt(r.projectId);
  const before = await service.db.transaction(team, async (tx) => ({ works: await worksOn(tx, r, on), held: await historyGet(tx, r.projectId) }));
  if (!before.works) return (await otherHistory(service, team, r.projectId, on, before.held)) ? { moved: false, other: true } : { moved: false };
  if (before.held && before.held.from !== on && !(path && (await hasHistory(service, team, r.projectId, before.held, on, path)))) {
    throw new Error(`the workspace keeps one from ${before.held.from} that the repo there lacks: send the bot a message, so it goes in, and try again`);
  }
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
    const copy: StoredHistory = { gen, packedMs, from: on, kind: "history", inner: ".", parts, bytes: first.size, sha256: first.sha256, tips: first.tips };
    const kept = await service.db.transaction(team, async (tx) => {
      if (!(await stillKept(tx, r)) || !(await worksOn(tx, r, on))) return false;
      const now = await historyGet(tx, r.projectId);
      if (now && now.from !== on && now.gen !== before.held?.gen) return false;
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

/** Whether the bot's repo on `on` has Git history that isn't the one kept, `held`, or that can't be. */
async function otherHistory(service: Service, team: string, projectId: string, on: string, held: StoredHistory | undefined): Promise<boolean> {
  try {
    // With no room for a bundle, the node answers only when there is nothing to send.
    return (await ask(service, team, projectId, on, { maxBytes: 0, ...(held ? { tips: held.tips } : {}) })).left !== undefined;
  } catch (error) {
    if (saidBy(error).includes(TOO_BIG)) return true;
    throw error;
  }
}

/** One piece of `copy` to the folder `path` on `on`: whether the repo there has that history, once put in, whatever was
 * committed since. */
async function send(service: Service, team: string, projectId: string, copy: StoredHistory, on: string, path: string, offset: number, piece: Uint8Array, more: boolean): Promise<boolean> {
  const call = { op: "history_restore", projectId, path, offset, sha256: copy.sha256, dataB64: Buffer.from(piece).toString("base64"), more } as const;
  // The last piece has the node put the whole repo back.
  const out = await executors(service).call(team, on, "project", call, more ? READ_TIMEOUT_MS : CLONE_TIMEOUT_MS);
  return out.kind === "history_restore" && out.hasGit;
}

/** Whether the kept history `copy` was put into the repo in `path` on `on`. */
export const hasHistory = (service: Service, team: string, projectId: string, copy: StoredHistory, on: string, path: string) =>
  send(service, team, projectId, copy, on, path, 0, new Uint8Array(0), true);

/**
 * Puts the bot's kept history `copy` into its folder `path` on `on`, whose files are there already, or into the repo
 * that folder has. Throws when it isn't there after, so the lead's start or move is tried again.
 */
export async function restoreHistory(service: Service, team: string, projectId: string, copy: StoredHistory, on: string, path: string): Promise<void> {
  let offset = 0;
  for await (const piece of folderPieces(service, team, { ...copy, at: botHistoryAt(projectId) })) {
    const more = offset + piece.length < copy.bytes;
    if ((await send(service, team, projectId, copy, on, path, offset, piece, more)) !== !more) throw new Error(`the Git history of ${projectId} wasn't put back on ${on}`);
    offset += piece.length;
  }
}
