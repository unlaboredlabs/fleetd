// What the link's tests share: a clock the test moves, a team with its address in front of each instance, a join
// code for a machine of it, and what the service wrote of a machine.
import type { Machine } from "fleetd/contracts";
import type { Frame } from "fleetd/fakes/node";
import type { Instance } from "../../src/instance.ts";
import { createEnrollToken } from "../../src/link/enrol.ts";
import { type TestDb, beatAll, team, waitUntil } from "../harness.ts";
import { type Front, front } from "./front.ts";

export const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);

/** A clock that stands still until the test moves it. */
export const clock = {
  at: NOW,
  now() {
    return this.at;
  },
};

/** Resets the shared test clock to `NOW` and beats every instance in parallel. */
export async function resetBeat(...instances: Instance[]): Promise<void> {
  clock.at = NOW;
  await beatAll(...instances);
}

/** Waits for `look` to give something, at most 5 s. */
export const until = <T>(look: () => Promise<T | null | undefined | false> | T | null | undefined | false, what = "it"): Promise<T> =>
  waitUntil(look, what, { tries: 500, intervalMs: 10 });

/** What a logged-in runner answers a `session_call runner_info` with. */
export const runnerReply = (call: Frame, login: "logged_in" | "logged_out" = "logged_in") => ({
  t: "session_reply",
  id: call.id,
  result: { ok: { kind: "runner_info", runner: "claude", supported: "*", versionOk: true, login, ...(login === "logged_in" ? {} : { problem: "claude is logged out" }) } },
});

export type TestTeam = Awaited<ReturnType<typeof fresh>>;

/**
 * A team of its own, with its address in front of each of `ports` alone (an instance's HTTP port each) and in front
 * of all of them. Its join codes are made through `via`.
 */
export async function fresh(db: TestDb, name: string, ports: number[], via: Instance) {
  const id = await team(db, name);
  const fronts: Front[] = [...ports.map((port) => front(name, [port])), front(name, ports)];
  return {
    id,
    name,
    /** Its address when only the n-th instance is behind it. */
    at: (n: number) => fronts[n] as Front,
    /** Its address with every instance behind it, the first that is up taking each socket. */
    all: fronts[ports.length] as Front,
    /** A join code, for `machineId` or for whatever name the computer asks for; `mac`: one made for the agents' Mac. */
    code: async (machineId?: string, mac = false) => (await via.service.db.transaction(id, (tx) => createEnrollToken(tx, clock, machineId, false, mac))).token,
    machine: async (machineId: string) => (await db.admin<{ data: Machine }[]>`select data from machines where team_id = ${id} and machine_id = ${machineId}`)[0]?.data,
    link: async (machineId: string) =>
      (
        await db.admin<{ connection_id: string | null; link_id: string; announced: string | null; seen_ms: string; load: unknown; busy: unknown; paused: unknown; runner: unknown }[]>`
          select * from machine_links where team_id = ${id} and machine_id = ${machineId}`
      )[0],
    /** The instance holding the machine's socket, by name. */
    holder: async (machineId: string) =>
      (
        await db.admin<{ name: string }[]>`
          select i.name from machine_links l join connections c on c.connection_id = l.connection_id join instances i using (instance_id)
          where l.team_id = ${id} and l.machine_id = ${machineId}`
      )[0]?.name,
    /** Makes the team's silence jobs due now, whatever the wait they asked for. */
    due: () => db.admin`update jobs set due_at = now() where team_id = ${id} and kind = 'link.silence'`,
    events: async () => (await db.admin<{ type: string; summary: string }[]>`select type, data ->> 'summary' as summary from events where team_id = ${id} order by seq`).map((e) => `${e.type}: ${e.summary}`),
    stop: () => Promise.all(fronts.map((f) => f.stop())),
  };
}
