// The workspace's copy of a bot's lead session (src/leads/copies.ts), over the real link: fleetd's fake node
// answers `session_copy` with fleetd's own piece rule (its shared/session_copy.ts) over a transcript the
// test writes, and each of the lead's turn ends pulls what is new into sealed objects of the team's: full pieces of
// about a MiB and one tail, so a copy is as big as its transcript however many turns it took. Only on a team that
// may use fleetd's computers, from a node that lists CAP_SESSION_COPY; a bot's erase takes its copy with it.
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { FakeNode, type Frame } from "fleetd/fakes/node";
import { copyPiece, wholeLines } from "fleetd/shared/session_copy";
import { CAP_SESSION_COPY } from "fleetd/shared/node_link";
import type { SessionCall } from "fleetd/shared/sessions";
import type { Instance } from "../../src/instance.ts";
import { COPY_JOB, copyGet, copyPieces } from "../../src/leads/copies.ts";
import { check, startsSettled } from "../../src/leads/follow.ts";
import * as plugs from "../../src/plugs.ts";
import * as tasksPlugs from "../../src/plugs/tasks.ts";
import { ERASED } from "../../src/projects/erased.ts";
import { s3StandIn } from "../artifacts/s3.ts";
import { type TestDb, envPatch, startPair, stopTeamsCluster } from "../harness.ts";
import { standIn } from "../stand_in.ts";
import { clock, fresh, NOW, type TestTeam, until } from "../link/fixtures.ts";

const s3 = s3StandIn();
let restoreEnv: () => void = () => {};
let db: TestDb;
let one: Instance;
let two: Instance;
const teams: TestTeam[] = [];
/** The teams that may use fleetd's computers. */
const allowed = new Set<string>();

beforeAll(async () => {
  clock.at = NOW;
  restoreEnv = envPatch(s3.env());
  ({ db, one, two } = await startPair({ clock }));
  // fleetd's computers are on: a lead can move, so it is copied.
  standIn(plugs, "providedOn", async () => true);
  standIn(tasksPlugs, "pickOf", async () => "own_first");
  standIn(plugs, "providedLimits", async (tx) => {
    const [at] = await tx<{ team: string }[]>`select current_setting('fleetd.team') as team`;
    return (allowed.has(at!.team) ? [{ max: 1 }] : []) as Awaited<ReturnType<typeof plugs.providedLimits>>;
  });
});
afterAll(async () => {
  await stopTeamsCluster(teams, db, one, two);
  restoreEnv();
  s3.stop();
  mock.restore();
});

const as = <T>(team: string, work: (tx: Bun.SQL) => Promise<T>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${team}, true)`;
    return await work(tx as unknown as Bun.SQL);
  });

/**
 * A team that may use fleetd's computers (unless `use` is false) and machine devbox linked through a fake node, whose lead session
 * `th-lead` has `transcript` as its text.
 */
async function linked(name: string, capabilities = [CAP_SESSION_COPY], use = true) {
  const t = await fresh(db, name, [one.httpPort, two.httpPort], one);
  teams.push(t);
  if (use) allowed.add(t.id);
  const node = new FakeNode(t.at(0).link, { machineId: "devbox", enrollToken: await t.code("devbox"), capabilities });
  const session: { transcript: string; asked: { offset?: number; sha256?: string }[]; refuses?: string } = { transcript: "", asked: [] };
  node.ws.addEventListener("message", (e) => {
    const frame = JSON.parse(e.data as string) as Frame;
    const call = frame.call as SessionCall | undefined;
    if (frame.t !== "session_call" || call?.op !== "session_copy") return;
    session.asked.push({ ...(call.offset === undefined ? {} : { offset: call.offset }), ...(call.sha256 === undefined ? {} : { sha256: call.sha256 }) });
    if (session.refuses) return node.send({ t: "session_reply", id: frame.id, result: { err: { code: "not_found", message: session.refuses } } });
    // As the node answers: whole lines only (fleetd's node/sessions/copy.ts).
    const masked = wholeLines(new TextEncoder().encode(session.transcript));
    const piece = copyPiece(masked, call.offset !== undefined && call.sha256 !== undefined ? { offset: call.offset, sha256: call.sha256 } : undefined);
    const copy = { sessionId: call.sessionId, projectId: "p1", cwd: "/work/p1", offset: piece.offset, size: masked.length, sha256: piece.sha256, dataB64: Buffer.from(masked.subarray(piece.offset, piece.end)).toString("base64"), more: piece.more };
    node.send({ t: "session_reply", id: frame.id, result: { ok: { kind: "session_copy", ...copy } } });
  });
  await node.tag("welcome");
  await until(async () => (await t.machine("devbox"))?.status === "online", "devbox online");
  await as(t.id, async (tx) => {
    await tx`insert into projects (machine_id, project_id, search, last_activity_at, data)
      values ('devbox', 'p1', 'p1', '', ${{ machineId: "devbox", projectId: "p1", title: "P1", workspaceRoot: "/work/p1" }}::jsonb) on conflict do nothing`;
    await tx`insert into leads (machine_id, project_id, thread_id, started_at, session_generation) values ('devbox', 'p1', 'th-lead', '2031-01-01T00:00:00.000Z', 0)`;
  });
  return { t, node, session };
}

const R = { machineId: "devbox", projectId: "p1" };

/** The lead's turn `threadId` ends on devbox, and the leads area follows it and runs its jobs. */
async function turnEnds(team: string, threadId = "th-lead"): Promise<void> {
  await as(team, (tx) => tx`insert into events (created_ms, type, machine_id, data) values (${NOW}, 'thread.completed', 'devbox', ${{ at: new Date(NOW).toISOString(), type: "thread.completed", summary: "", machineId: "devbox", threadId }}::jsonb)`);
  await Promise.all([check(one.service, team), check(two.service, team)]);
  for (let i = 0; i < 3; i++) {
    await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${team} and kind like 'leads.%'`;
    await Promise.all([one.jobs(), two.jobs()]);
    await Promise.all([startsSettled(one.service), startsSettled(two.service)]);
  }
}

/** The copy's row, and its text as the workspace opens it. */
async function copyOf(team: string) {
  const copy = await one.service.db.transaction(team, (tx) => copyGet(tx, R));
  if (!copy) return undefined;
  let text = "";
  for await (const piece of copyPieces(one.service, team, copy)) text += new TextDecoder().decode(piece);
  return { ...copy, text };
}

const piecesIn = (team: string) => [...s3.objects.keys()].filter((k) => k.startsWith(`t/${team}/leads/copy/`)).sort();
/** The copy's objects as the workspace's storage counts them: each one's path and size. */
const rowsIn = (team: string) => as(team, (tx) => tx<{ path: string; bytes: string }[]>`select path, bytes from stored_objects where starts_with(path, 'leads/copy/') order by path`).then((rows) => rows.map((r) => ({ path: r.path, bytes: Number(r.bytes) })));
const copyJobs = async (team: string) => Number((await db.admin<{ n: string }[]>`select count(*) as n from jobs where team_id = ${team} and kind = ${COPY_JOB}`)[0]?.n);

test("each turn's end pulls only what is new, sealed; a rewritten start is copied whole again, and the older copy goes", async () => {
  const { t, session } = await linked("copies");
  session.transcript = '{"type":"user","sessionId":"th-lead","message":"Plan the launch."}\n{"type":"assistant","sessionId":"th-lead"}\n{"partial":';
  await turnEnds(t.id);
  const first = await until(() => copyOf(t.id), "the first copy");
  // Whole lines only: the line claude is still writing waits for the next copy.
  expect(first).toMatchObject({ threadId: "th-lead", cwd: "/work/p1", gen: 1, parts: 0, fullBytes: 0, text: session.transcript.slice(0, session.transcript.lastIndexOf("\n") + 1) });
  expect(first.bytes).toBe(first.text.length);
  // Under a MiB, it is the copy's tail. Sealed: the bucket never holds the words.
  const tail1 = `t/${t.id}/leads/copy/th-lead/1/t${first.bytes}`;
  expect(piecesIn(t.id)).toEqual([tail1]);
  expect(new TextDecoder().decode(s3.objects.get(tail1)?.bytes)).not.toContain("Plan the launch");

  // The next turn: only what is new is asked for and sent, and the tail holds both; the one before goes.
  session.transcript = `${first.text}{"type":"user","sessionId":"th-lead","message":"And the docs?"}\n`;
  await turnEnds(t.id);
  const second = await until(async () => ((await copyOf(t.id))?.bytes === session.transcript.length ? await copyOf(t.id) : undefined), "the second pull");
  expect(second).toMatchObject({ gen: 1, parts: 0, fullBytes: 0, text: session.transcript, bytes: session.transcript.length });
  expect(session.asked.at(-1)).toEqual({ offset: first.bytes, sha256: first.sha256 });
  expect((await rowsIn(t.id)).map((r) => r.path)).toEqual([`leads/copy/th-lead/1/t${second.bytes}`]);

  // A scrub rewrote an earlier line: the node answers from 0, and the copy is that text alone, its older pieces gone.
  session.transcript = session.transcript.replace("Plan the launch.", "Plan the [key hidden] launch.");
  await turnEnds(t.id);
  const third = await until(async () => ((await copyOf(t.id))?.gen === 2 ? await copyOf(t.id) : undefined), "the copy from 0");
  expect(third).toMatchObject({ gen: 2, parts: 0, text: session.transcript });
  await until(() => piecesIn(t.id).length === 1, "the older pieces gone");
  expect(piecesIn(t.id)).toEqual([`t/${t.id}/leads/copy/th-lead/2/t${third.bytes}`]);

  // Its turn ends again with nothing new: the copy stays as it is.
  await turnEnds(t.id);
  expect(await copyOf(t.id)).toMatchObject({ gen: 2, parts: 0, text: session.transcript });

  // A fresh lead session (a new generation): its copy replaces the older session's, whose objects go.
  await as(t.id, (tx) => tx`update leads set thread_id = 'th-next' where machine_id = 'devbox' and project_id = 'p1'`);
  session.transcript = '{"type":"user","sessionId":"th-next","message":"Start over."}\n';
  await turnEnds(t.id, "th-next");
  const next = await until(async () => ((await copyOf(t.id))?.threadId === "th-next" ? await copyOf(t.id) : undefined), "the new session's copy");
  expect(next).toMatchObject({ threadId: "th-next", gen: 1, parts: 0, text: session.transcript });
  await until(() => piecesIn(t.id).length === 1, "the older session's pieces gone");
  expect(piecesIn(t.id)).toEqual([`t/${t.id}/leads/copy/th-next/1/t${next.bytes}`]);

  // The bot's erase takes its copy: its objects go with the erase's leftovers.
  await one.service.db.transaction(t.id, async (tx) => {
    await tx`delete from lead_copies where machine_id = 'devbox' and project_id = 'p1'`;
    await ERASED.erased(tx, R, { recordings: [], blobs: [], skillBundles: [], leadCopies: ["th-next"] });
  });
  // The erase's job drops their rows; the objects' job then deletes their bytes.
  for (let i = 0; i < 2; i++) {
    await db.admin`update jobs set due_at = now() - interval '1 second' where team_id = ${t.id}`;
    await Promise.all([one.jobs(), two.jobs()]);
  }
  await until(() => piecesIn(t.id).length === 0, "the erased bot's copy gone");
});

test("a team that can't use fleetd's computers can't move a lead: nothing is copied, nor is a job queued", async () => {
  const { t, session } = await linked("no-credits", [CAP_SESSION_COPY], false);
  session.transcript = '{"type":"user","sessionId":"th-lead"}\n';
  await turnEnds(t.id);
  expect(session.asked).toEqual([]);
  expect(await copyJobs(t.id)).toBe(0);
  expect(await copyOf(t.id)).toBeUndefined();
});

test("a model whose sessions have no copy isn't asked for one and warns of nothing; one that should have one says why it failed", async () => {
  const { t, session } = await linked("no-transcript");
  const said: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void said.push(args.join(" ")));
  const copied = () => said.filter((line) => line.includes("wasn't copied"));
  const runsOn = (model: string) => as(t.id, (tx) => tx`insert into threads (machine_id, thread_id, project_id, last_progress_at, data)
    values ('devbox', 'th-lead', 'p1', '', ${{ status: "idle", model }}::jsonb) on conflict (team_id, machine_id, thread_id) do update set data = excluded.data`);
  session.refuses = "session th-lead has no transcript on this machine";
  for (const model of ["gpt-6.3-astra", "gemini-4-neon", "grok-4.7"]) {
    await runsOn(model);
    await turnEnds(t.id);
  }
  expect(session.asked).toEqual([]);
  expect(copied()).toEqual([]);
  // Before its thread names a model, the one it was launched on says it.
  await as(t.id, async (tx) => {
    await tx`delete from threads where thread_id = 'th-lead'`;
    await tx`update leads set profile_launched = ${JSON.stringify({ model: "gpt-6.3-astra" })}`;
  });
  await turnEnds(t.id);
  expect(session.asked).toEqual([]);
  await runsOn("claude-opus-5-6");
  await turnEnds(t.id);
  expect(session.asked.length).toBeGreaterThan(0);
  expect(new Set(copied())).toEqual(new Set([`leads: ${t.id}: the lead session of p1 on devbox wasn't copied: session th-lead has no transcript on this machine`]));
  warn.mockRestore();
});
