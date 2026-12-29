// A shared port's server, as the hub's hub/share_links/tools.ts keeps it: an agent's share_port may name the `command`
// that serves the port, and `share_link_open` checks the port before it opens a link, so a person's card says "Preview
// stopped" instead of opening a dead page, with Restart when there is a command to run again.
//
// - A machine of the workspace's own: its node's `preview_serve` session call (node/share/serve.ts, CAP_PREVIEW_SERVE)
//   checks the port, and with `start`, when nothing answers, starts the command there as fleetd's own, past the
//   agent's turn, until the link ends. A node from before it, or one offline, can't say: the link opens as before.
// - fleetd's computers: the port is dialed in the session's computer, live or kept for the link
//   (src/plugs.ts `computerHere`), on the instance that holds the team's (`boxServe`; from another one over
//   `/share_links/serve`). With `start`, when nothing answers, the command runs in that computer detached, in a process
//   session of its own, in the session's folder: it outlives the call and the agent's turn, its group listening on the
//   kept port spared as the kept file says, until the link ends and no link keeps the computer.
//
// An agent's links end when its order closes or it is stopped (`endEnded`), as the hub's do: their servers stop with
// them (the node's keeper stops the group fleetd started, and a kept computer goes once no link keeps it).
import { PATH, type ScreenBox, shq } from "fleetd/browser/box_chrome";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { CAP_PREVIEW_SERVE } from "fleetd/shared/share_kept";
import type { SessionResult } from "fleetd/shared/sessions";
import { failure, type PeerHandler, type Service } from "../area.ts";
import { links, machineLink } from "../link/area.ts";
import { computerHere, computersAt } from "../plugs.ts";
import { open as dialPort, Unreachable } from "./dial.ts";
import { gate } from "./gate.ts";
import { keptAfter } from "./kept.ts";
import * as rows from "./rows.ts";
import type { LinkRow } from "./rows.ts";

/** How long a start waits for the machine: the node's own wait for the port (ANSWER_WAIT_MS, 30 s), and some. */
const START_WAIT_SEC = 45;
/** How long a check waits. */
const CHECK_WAIT_SEC = 10;

export type Served = { answering: boolean; started?: boolean; log?: string; why?: string; cwd?: string };

/** Whether a dial reaches the port on fleetd's computers: undefined when it can't say. */
async function boxAnswers(service: Service, team: string, l: LinkRow): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), CHECK_WAIT_SEC * 1000)));
  const dialing = dialPort(service, team, l);
  try {
    const got = await Promise.race([dialing, late]);
    if (got === "late") {
      void dialing.then((d) => d.destroy(), () => {});
      return undefined;
    }
    got.destroy();
    return true;
  } catch (error) {
    return error instanceof Unreachable ? false : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** What a start on fleetd's computers asks: the session's computer, its port, and what to run there. */
export type BoxServe = { thread: string; port: number; command: string; cwd?: string };
/** How long a start in a computer waits for its port, as the node's own start does. */
const BOX_ANSWER_MS = 30_000;
/**
 * How long another instance waits for the holder's `boxServe`: opening a kept computer, the command's own start
 * (`timeoutSec: 30`) and the wait for its port, and some; within the peer server's idle cut-off (IDLE_SECONDS, 120 s).
 */
export const BOX_PEER_WAIT_MS = 75_000;

/** Whether `port` answers in the computer: 127.0.0.1, then ::1, as ./dial.ts dials it. */
async function guestAnswers(guest: ScreenBox, port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1"]) {
    try {
      (await guest.dial(host, port)).destroy();
      return true;
    } catch {}
  }
  return false;
}

/**
 * On the instance that holds the team's computers: when nothing answers on the port in the session's computer,
 * starts `c.command` there and waits for the port. "elsewhere" on another instance.
 */
export async function boxServe(service: Service, team: string, c: BoxServe, answerMs = BOX_ANSWER_MS): Promise<Served | "elsewhere"> {
  const computer = await computerHere(service, team, c.thread);
  if (computer === "elsewhere") return computer;
  if (!computer) return { answering: false, why: "The agent's computer isn't running now: ask the agent to share it again." };
  const { guest, home } = computer;
  if (await guestAnswers(guest, c.port)) return { answering: true, ...(computer.cwd !== undefined ? { cwd: computer.cwd } : {}) };
  const cwd = c.cwd ?? computer.cwd;
  if (!cwd) return { answering: false, why: "Its folder isn't known: ask the agent to share it again with cwd." };
  const log = `${home}/tmp/fleetd-port-${c.port}.log`;
  const script = `mkdir -p ${shq(`${home}/tmp`)} && setsid bash -lc ${shq(c.command)} </dev/null >>${shq(log)} 2>&1 &`;
  const out = await guest.run({ argv: ["sh", "-c", script], cwd, env: { PATH, HOME: home, PORT: String(c.port) }, timeoutSec: 30 });
  if (out.notRun || out.exitCode !== 0) return { answering: false, cwd, why: out.notRun ?? `The command didn't start: ${out.outputTail.trim().slice(-300) || `exit ${out.exitCode}`}` };
  const until = Date.now() + answerMs;
  let answering = false;
  while (!(answering = await guestAnswers(guest, c.port)) && Date.now() < until) await Bun.sleep(250);
  return {
    answering,
    started: true,
    log,
    cwd,
    ...(answering ? {} : { why: `Its port didn't answer within ${Math.round(answerMs / 1000)} seconds. Its log: ${log}.` }),
  };
}

/** `boxServe` from whichever instance holds the team's computers: undefined when none answers. */
async function boxServeAnywhere(service: Service, team: string, c: BoxServe): Promise<Served | undefined> {
  const here = await boxServe(service, team, c);
  if (here !== "elsewhere") return here;
  const address = await computersAt(service, team);
  if (address === undefined) return { answering: false, why: "The agent's computer isn't running now: ask the agent to share it again." };
  const res = await service.peer(address, "/share_links/serve", { team, ...c }, BOX_PEER_WAIT_MS);
  if (!res?.ok) return undefined;
  return (await res.json()) as Served;
}

/** `/share_links/serve`, on the holder: `boxServe` for another instance. */
export const servePeer: PeerHandler = async (request, service) => {
  const b = (await request.json().catch(() => ({}))) as Partial<BoxServe> & { team?: unknown };
  if (typeof b.team !== "string" || typeof b.thread !== "string" || typeof b.port !== "number" || typeof b.command !== "string") {
    return Response.json({ error: "not a preview start" }, { status: 400 });
  }
  const out = await boxServe(service, b.team, { thread: b.thread, port: b.port, command: b.command, ...(typeof b.cwd === "string" ? { cwd: b.cwd } : {}) });
  return out === "elsewhere" ? Response.json({ error: "the team's computers aren't held here" }, { status: 409 }) : Response.json(out);
};

/**
 * Asks where the link's port is whether it answers, and with `start`, when it doesn't, to start the link's command
 * there. Undefined when that can't be said: the link is taken to be up, as before.
 */
export async function served(service: Service, team: string, l: LinkRow, start: boolean): Promise<Served | undefined> {
  if (l.machineId === RUNNER_ID) {
    if (!start || l.command === undefined || !l.threadRef) {
      const answering = await boxAnswers(service, team, l);
      return answering === undefined ? undefined : { answering };
    }
    const out = await boxServeAnywhere(service, team, { thread: l.threadRef.threadId, port: l.port, command: l.command, ...(l.cwd !== undefined ? { cwd: l.cwd } : {}) });
    if (out?.cwd !== undefined && l.cwd === undefined) await service.db.transaction(team, (tx) => rows.setCwd(tx, l.name, out.cwd as string));
    return out;
  }
  const link = await service.db.transaction(team, (tx) => machineLink(tx, l.machineId));
  if (!link?.linked || !link.capabilities.includes(CAP_PREVIEW_SERVE)) return undefined;
  const go = start && l.command !== undefined && l.threadRef !== undefined;
  const call = {
    op: "preview_serve",
    ...(l.threadRef ? { thread: l.threadRef.threadId } : {}),
    port: l.port,
    start: go,
    ...(go ? { command: l.command, ...(l.cwd !== undefined ? { cwd: l.cwd } : {}), untilMs: l.expiresMs } : {}),
  };
  try {
    const reply = (await links(service).request(team, l.machineId, { t: "session_call", id: "", call } as never, { waitSec: go ? START_WAIT_SEC : CHECK_WAIT_SEC })) as {
      result?: SessionResult;
    };
    const out = reply.result && "ok" in reply.result ? reply.result.ok : undefined;
    if (out?.kind !== "preview_serve") return undefined;
    if (go && l.cwd === undefined && out.cwd !== undefined) await service.db.transaction(team, (tx) => rows.setCwd(tx, l.name, out.cwd as string));
    return { answering: out.answering, ...(out.started ? { started: true } : {}), ...(out.log ? { log: out.log } : {}), ...(out.why ? { why: out.why } : {}) };
  } catch {
    return undefined;
  }
}

/** Whether a Restart can start the link's server: a command to run, in the session that shared it. */
export const restartable = (l: LinkRow) => l.command !== undefined && l.threadRef !== undefined;

/** What share_port tells the agent about its server, from how the share's check went. */
export function serverNext(l: LinkRow, out: Served | undefined): string {
  if (l.command === undefined) return "Without a command, nobody can restart the server once it stops: share_port again with command to have fleetd run it.";
  if (out === undefined) return "Its machine didn't say whether the port answers.";
  if (!out.answering) return `The port doesn't answer: ${out.why ?? "nothing listens there."}${out.log ? ` Its log: ${out.log}.` : ""} Fix it and share_port again.`;
  const kept = out.started ? "fleetd started your command and keeps it running" : "The port answers. fleetd starts your command again if it stops, and keeps it running";
  return `${kept} past your turn, until the link ends or your order closes.${out.log ? ` Its log: ${out.log}.` : ""}`;
}

/**
 * An order closed or an agent stopped: the open links its agents made end, each an audit line of the workspace's, and
 * their machines are told (the node stops the servers it started for them). Run as the team's events come; never
 * throws.
 */
export async function endEnded(service: Service, team: string): Promise<void> {
  try {
    const now = service.clock.now();
    await service.db.transaction(team, async (tx) => {
      const ended = await tx<{ name: string; cancelled: boolean }[]>`
        select distinct l.name, t.state = 'cancelled' as cancelled from share_links l
        join tasks t on t.thread_id = l.thread_id
        left join workstreams w on 'W' || w.n = t.workstream_id and w.machine_id = t.machine_id and w.project_id = t.project_id
        where l.actor_kind = 'agent' and l.revoked_ms is null and l.expires_ms > ${now}
          and (t.state = 'cancelled' or (w.state is not null and w.state <> 'open'))`;
      const machines: string[] = [];
      for (const e of ended) {
        const l = await rows.link(tx, e.name);
        if (!l || !(await rows.revoke(tx, l.name, now))) continue;
        const why = e.cancelled ? "its agent was stopped" : "its order closed";
        await rows.said(tx, service.clock, "revoke", l, { kind: "workspace", name: "fleetd" }, `Stopped the share link of port ${l.port}: ${why}`);
        gate(service).forget(team, l.name);
        gate(service).seen.delete(l.name);
        machines.push(l.machineId);
      }
      keptAfter(service, tx, machines);
    });
  } catch (error) {
    console.warn(`share links: an ended agent's links weren't ended: ${failure(error)}`);
  }
}
