// What an agent's open link keeps after the agent ends: the dev server it shared, until the link ends.
//
// - A machine of the workspace's own: its node keeps the port's processes, told which as the hub tells it
//   (`share_kept`, the hub's hub/share_links/kept.ts): every open link an agent made on it, sent once a link is made,
//   renewed or stopped, or the switch flips, has committed, and as the machine links (src/link/socket.ts). A node that
//   doesn't list CAP_SHARE_KEPT keeps nothing and is told nothing. A person's link names no session: it keeps nothing.
// - fleetd's computers: as on a node, any stop of the session ends its claude (its turn, its Monitors) as ever, and
//   only its computer and the server are kept: fleetd's host in the computer spares the group listening on each kept
//   port (`keptPorts`, written there as fleetd's kept file), at most KEEP_MS past the session's last step. A person's
//   own renew of the link (from an app, never an agent's tool call) keeps it up to the link's end (share_link_keeps).
//   Once no link keeps it, the computer goes.
import { CAP_SHARE_KEPT, type KeptLink, type KeptPort } from "fleetd/shared/share_kept";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { HubFrame } from "fleetd/shared/node_link";
import { afterCommit, bySystem, failure, type Service, type Tx, viewing } from "../area.ts";
import { links } from "../link/area.ts";
import { freshComputer } from "../plugs.ts";
import * as rows from "./rows.ts";

/** How long past its session's last step an agent's link keeps its computer on fleetd's computers. */
export const KEEP_MS = 2 * 60 * 60_000;

/** The agents' open links on `machineId`, as `share_kept` lists them: none while the switch is off. */
export async function keptOn(tx: Tx, machineId: string, now: number): Promise<KeptLink[]> {
  if (!(await rows.enabled(tx))) return [];
  return (await rows.openLinks(tx, now)).flatMap((l) =>
    l.machineId === machineId && l.createdBy.kind === "agent" && l.threadRef ? [{ thread: l.threadRef.threadId, port: l.port, untilMs: l.expiresMs }] : [],
  );
}

/** Tells `machineId` what it keeps now, when its node keeps anything (an older one doesn't); never throws. */
export async function sendKept(service: Service, team: string, machineId: string): Promise<void> {
  if (machineId === RUNNER_ID) return;
  try {
    const kept = await service.db.transaction(team, async (tx) => {
      const [link] = await tx<{ capabilities: string[] }[]>`select capabilities from machine_links where machine_id = ${machineId} and connection_id is not null`;
      return link?.capabilities.includes(CAP_SHARE_KEPT) ? await keptOn(tx, machineId, service.clock.now()) : undefined;
    });
    if (kept) await links(service).send(team, machineId, { t: "share_kept", links: kept } as HubFrame);
  } catch (error) {
    // An offline machine is told as it links again.
    console.warn(`share links: ${machineId} wasn't told what it keeps: ${failure(error)}`);
  }
}

/** `sendKept` to each of `machineIds` once `tx` has committed. */
export function keptAfter(service: Service, tx: Tx, machineIds: Iterable<string>): void {
  const ids = [...new Set(machineIds)].filter((m) => m !== RUNNER_ID);
  if (ids.length > 0) afterCommit(tx, (_db, team) => void viewing(bySystem("a computer keeps the links of every bot on it"), () => Promise.all(ids.map((m) => sendKept(service, team, m)))));
}

/** Every machine of the workspace's own an agent's open link is on: what a switch tells. */
export async function agentMachines(tx: Tx, now: number): Promise<string[]> {
  return (await rows.openLinks(tx, now)).flatMap((l) => (l.createdBy.kind === "agent" && l.threadRef && l.machineId !== RUNNER_ID ? [l.machineId] : []));
}

/** A person's own renew of an agent's link on fleetd's computers: its computer kept up to the link's new end. */
export async function keepUntil(tx: Tx, name: string, untilMs: number): Promise<void> {
  await tx`insert into share_link_keeps (name, until_ms) values (${name}, ${untilMs}) on conflict (team_id, name) do update set until_ms = excluded.until_ms`;
}

/**
 * The ports an agent's open links keep in the computer of the session `sessionId` on fleetd's computers, its last step
 * at `lastMs`, each until its link's end: a link an agent of the session made, open, within KEEP_MS of that step or a
 * person's renew, with the switch on. None: nothing keeps it.
 */
export async function keptPorts(tx: Tx, sessionId: string, lastMs: number, now: number): Promise<KeptPort[]> {
  if (!(await rows.enabled(tx))) return [];
  const links = await tx<{ port: string; expires_ms: string; until_ms: string | null }[]>`
    select l.port, l.expires_ms, k.until_ms from share_links l left join share_link_keeps k on k.team_id = l.team_id and k.name = l.name
    where l.machine_id = ${RUNNER_ID} and l.thread_id = ${sessionId} and l.actor_kind = 'agent' and l.revoked_ms is null and l.expires_ms > ${now}`;
  if (links.length && await freshComputer(tx, sessionId)) return [];
  return links.flatMap((l) => (now < lastMs + KEEP_MS || Number(l.until_ms ?? 0) > now ? [{ port: Number(l.port), untilMs: Number(l.expires_ms) }] : []));
}
