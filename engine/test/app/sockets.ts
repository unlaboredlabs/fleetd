// A workspace with limited bots, and app sockets of its people on an `AppChannel` with nothing else of an instance:
// what the tests of who is told what stand on.
import type { HubEvent, PersonId, ProjectRef } from "fleetd/contracts";
import { AppChannel, type Conn, type Deps } from "../../src/app/channel.ts";
import type { Tx } from "../../src/area.ts";
import type { Db } from "../../src/db.ts";
import { append } from "../../src/events.ts";
import { sha256, verifyIn } from "../../src/keys/index.ts";
import { accessChanged } from "../../src/people/events.ts";
import { key, project, type TestDb } from "../harness.ts";

export type Frame = Record<string, unknown> & { t: string };
export type Socket = { conn: Conn; frames: Frame[]; events(): (HubEvent & { t: "event" })[]; snapshots(): (Frame & { projects: ProjectRef[]; attention: HubEvent[] })[] };

export const ref = (projectId: string, machineId = "m1") => ({ machineId, projectId }) as ProjectRef;

/** A clock the test moves. */
export const clockAt = (ms: number) => {
  const clock = { ms, now: () => clock.ms };
  return clock;
};

export function channel(db: Db, clock: { now(): number }, more: Partial<Deps> = {}): AppChannel {
  return new AppChannel({
    db,
    clock,
    call: async () => undefined,
    serves: () => false,
    handler: () => undefined,
    peer: async () => undefined,
    instanceId: INSTANCE,
    admit: () => undefined,
    ...more,
  });
}

export const INSTANCE = "00000000-0000-4000-8000-000000000001";
export const instanceRow = (db: TestDb, id = INSTANCE, address = "http://127.0.0.1:1") =>
  db.admin`insert into instances (instance_id, name, address, version) values (${id}, ${id}, ${address}, 'test')`;

/** An app of `secret`'s person on `to`, with its snapshot and streaming from it, as the apps do. */
export async function open(to: AppChannel, db: Db, team: string, secret: string, stream = true): Promise<Socket> {
  const frames: Frame[] = [];
  const ws = { readyState: WebSocket.OPEN, getBufferedAmount: () => 0, send: (text: string) => void frames.push(JSON.parse(text)), close() {}, ping() {} };
  const caller = await verifyIn(db, team, sha256(secret), 1, false);
  const conn = to.open(ws as never, team, { key: secret, caller, features: [] });
  await conn.opening;
  const socket: Socket = {
    conn,
    frames,
    events: () => frames.filter((f) => f.t === "event") as never,
    snapshots: () => frames.filter((f) => f.t === "snapshot") as never,
  };
  if (stream) await to.message(conn, JSON.stringify({ t: "events", cursor: frames.find((f) => f.t === "snapshot")?.cursor }));
  return socket;
}

export async function until(what: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("it didn't happen in time");
    await Bun.sleep(5);
  }
}

/** A person of the team with a device that reads every machine: its key. */
export async function person(db: TestDb, team: string, id: string, role = "member"): Promise<string> {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${team}, ${id}, ${id}, ${role}, 1)`;
  return await key(db, team, id, { role: "operate", human: true, person: id });
}

export async function bots(db: TestDb, team: string, ...ids: string[]): Promise<void> {
  for (const id of ids) await project(db, team, "m1", id);
}

/** Limits a bot to `people`, or opens it to everyone, as the change of access will. */
export async function limit(tx: Tx, bot: ProjectRef, people: readonly string[] | undefined, told = true, now = 1): Promise<void> {
  await tx`delete from bot_limits where machine_id = ${bot.machineId} and project_id = ${bot.projectId}`;
  if (people) {
    await tx`insert into bot_limits (machine_id, project_id, limited_by, limited_ms) values (${bot.machineId}, ${bot.projectId}, 'ann', 1)`;
    let n = 0;
    for (const id of people) await tx`insert into bot_people (machine_id, project_id, person_id, added_by, added_ms) values (${bot.machineId}, ${bot.projectId}, ${id}, 'ann', ${++n})`;
  }
  if (told) await accessChanged(tx, now, bot, people !== undefined);
}

export const event = (tx: Tx, type: string, more: Partial<HubEvent>) =>
  append(tx, { now: () => 1000 }, { at: new Date(1000).toISOString(), type, summary: "", ...more } as never);

export type { PersonId };
