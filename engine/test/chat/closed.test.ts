// The "Done in …" stamp on the reply that closes an order (src/chat/closed.ts) is true of what the reply answers, as
// the hub's is (fleetd's test/chat-closed.test.ts, the same cases). An order left open for weeks and closed in a minute
// would otherwise read as weeks of work under that minute's reply.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChangeState } from "fleetd/contracts";
import { stampClosed } from "../../src/chat/closed.ts";
import { add, byId, setAddressed } from "../../src/chat/messages.ts";
import type { Instance } from "../../src/instance.ts";
import { create } from "../../src/train/records.ts";
import { project, team, type TestDb, stopCluster, startOne, whole } from "../harness.ts";
import { clock, NOW } from "../link/fixtures.ts";

const MIN = 60_000;
const WEEKS = 450 * 60;

let db: TestDb;
let one: Instance;
let id: string;
let bots = 0;

beforeAll(async () => {
  clock.at = NOW;
  ({ db, one } = await startOne({ clock }));
  id = await team(db, "stamps");
});
afterAll(() => stopCluster(db, one));

/** An order opened at `opened`, asked for a minute before; every time in minutes before NOW, when its lead's run ends. */
async function closing(o: {
  opened: number;
  /** The run that closes it began. */
  began: number;
  closed: number;
  agents?: [from: number, to: number][];
  /** The train's reviews of its pull requests. */
  reviews?: [from: number, to: number][];
  /** Its pull requests' time on the train: landed at its end, or still there in state `open`. */
  prs?: [from: number, to: number][];
  open?: ChangeState;
  /** The person's messages after the order opened, the closing reply naming the first when `named`. */
  said?: number[];
  named?: boolean;
  /** They still wait behind the closing run, whose reply answers none of them. */
  waiting?: boolean;
  /** The lead's turns before it. */
  turns?: [from: number, to: number][];
  /** Where the lead runs: its bot's machine, or fleetd's computers. */
  on?: string;
}) {
  const p = `p${++bots}`;
  const thread = `lead-${p}`;
  const { projectRef: r, workstreamId } = await project(db, id, "m1", p, "Search is slow");
  const at = (min: number) => NOW - min * MIN;
  const iso = (min: number) => new Date(at(min)).toISOString();
  return whole(one.service.db, id, async (tx) => {
    const event = async (min: number, type: string, machine: string, data: object) =>
      Number((await tx<{ seq: string }[]>`insert into events (created_ms, type, machine_id, data) values (${at(min)}, ${type}, ${machine}, ${data as never}::jsonb) returning seq`)[0]?.seq);
    const turn = (min: number, type: string) => event(min, type, o.on ?? "m1", { type, threadId: thread });
    await tx`update workstreams set data = data || ${{ createdAt: iso(o.opened) }}::jsonb, requested_basis = 'chat', requested_ms = ${at(o.opened + 1)}
      where n = ${Number(workstreamId.slice(1))}`;
    for (const [kind, from, to] of [...(o.agents ?? []).map((a) => ["write", ...a] as const), ...(o.reviews ?? []).map((a) => ["review", ...a] as const)]) {
      await tx`insert into tasks (machine_id, project_id, workstream_id, state, data)
        values ('m1', ${p}, ${workstreamId}, 'done', ${{ kind, createdAt: iso(from), endedAt: iso(to) }}::jsonb)`;
    }
    for (const [i, [from, to]] of (o.prs ?? []).entries()) {
      await create(tx, {
        changeId: "", projectRef: r, repo: `acme/${p}`, prNumber: i + 1, prUrl: `https://github.com/acme/${p}/pull/${i + 1}`, branch: "search",
        workstreamId, headSha: "abc", state: o.open ?? "merged", reviews: [], createdAt: iso(from), updatedAt: iso(to),
      });
    }
    const said: string[] = [];
    for (const min of o.said ?? []) said.push((await add(tx, clock, r, { author: "human", text: "And now?", createdMs: at(min), delivery: "delivered" })).message.messageId);
    for (const [from, to] of [[o.opened + 1, o.opened - 1] as const, ...(o.turns ?? [])]) {
      await turn(from, "thread.started");
      await turn(to, "thread.completed");
    }
    const closes = () => event(o.closed, "workstream.done", "m1", { type: "workstream.done", projectId: p, data: { workstreamId } });
    if (o.closed > o.began) await closes();
    await turn(o.began, "thread.started");
    if (o.closed <= o.began) await closes();
    const { message } = await add(tx, clock, r, {
      author: "lead", text: `${o.named ? `[${said[0]}] ` : ""}Search is fast now.`, source: `lead:${thread}:b`, createdMs: NOW - 1000,
    });
    if (o.waiting) await setAddressed(tx, clock, message, []);
    await stampClosed(tx, clock, r, thread, await turn(0, "thread.completed"));
    const stamp = (await byId(tx, message.messageId))?.closed;
    return stamp && { minutes: stamp.ms / MIN, agents: stamp.agents };
  });
}

test("the stamp counts from the message the reply answers when the order had come to rest", async () => {
  const old: [number, number] = [WEEKS - 2, WEEKS - 60];
  // Asked today, closed a minute later with no agent, its lead on its bot's machine or on fleetd's computers.
  expect(await closing({ opened: WEEKS, agents: [old], said: [2], began: 2, closed: 1 })).toEqual({ minutes: 1, agents: 0 });
  expect(await closing({ opened: WEEKS, agents: [old], said: [2], began: 2, closed: 1, on: "hosted" })).toEqual({ minutes: 1, agents: 0 });
  // Asked today, an agent of today did it, and the reply as it ended names the message, or none as most do.
  const today = { opened: WEEKS, agents: [old, [58, 5]] as [number, number][], said: [60], turns: [[60, 57]] as [number, number][], began: 4, closed: 1 };
  expect(await closing({ ...today, named: true })).toEqual({ minutes: 59, agents: 1 });
  expect(await closing(today)).toEqual({ minutes: 59, agents: 1 });
  // A second agent for a message sent while the first works doesn't start the time over.
  expect(await closing({ ...today, agents: [old, [58, 5], [38, 6]], said: [60, 40], turns: [[60, 57], [40, 37]] })).toEqual({ minutes: 59, agents: 2 });
});

// Asked, two agents, and the lead woken as they ended.
const usual = { opened: 180, agents: [[178, 40], [120, 20]] as [number, number][], began: 4, closed: 1 };

test("the stamp keeps the order's whole time, from its request, while its work goes on", async () => {
  expect(await closing(usual)).toEqual({ minutes: 180, agents: 2 });
  // "Any news?" while an agent works, or while the lead's closing turn runs.
  expect(await closing({ ...usual, said: [30], named: true, turns: [[30, 29]] })).toEqual({ minutes: 180, agents: 2 });
  expect(await closing({ ...usual, said: [3] })).toEqual({ minutes: 180, agents: 2 });
});

test("the stamp keeps the order's whole time for a message sent while the train reviews its pull request, and doesn't count the review", async () => {
  expect(await closing({ ...usual, agents: [[178, 40]], reviews: [[40, 5]], said: [15], named: true, turns: [[15, 14]] })).toEqual({ minutes: 180, agents: 1 });
});

test("the stamp keeps the order's whole time for a message sent while its pull request waits on the train, or as the lead is about to be woken", async () => {
  const pr = { ...usual, agents: [[178, 60]] as [number, number][], reviews: [[60, 40]] as [number, number][], prs: [[60, 5]] as [number, number][] };
  // In CI or the queue, no agent or review at work: the reply names the message, or none and its turn took it in.
  expect(await closing({ ...pr, said: [15], named: true, turns: [[15, 14]] })).toEqual({ minutes: 180, agents: 1 });
  expect(await closing({ ...pr, said: [5.5] })).toEqual({ minutes: 180, agents: 1 });
  // Sent back by CI, and a second agent started for the message.
  expect(await closing({ ...pr, agents: [[178, 60], [28, 6]], open: "ci_failed", said: [30], turns: [[30, 27]] })).toEqual({ minutes: 180, agents: 2 });
  // The last work is over, the lead not yet woken.
  expect(await closing({ ...pr, said: [4.5] })).toEqual({ minutes: 180, agents: 1 });
  expect(await closing({ ...usual, agents: [[178, 40], [120, 5]], said: [4.5] })).toEqual({ minutes: 180, agents: 2 });
  // A pull request that landed weeks ago holds nothing back.
  expect(await closing({ opened: WEEKS, prs: [[WEEKS - 60, WEEKS - 90]], said: [2], began: 2, closed: 1 })).toEqual({ minutes: 1, agents: 0 });
});

test("the stamp keeps the order's whole time when a message still waits behind the closing turn, whose reply answers none", async () => {
  expect(await closing({ ...usual, said: [4.5], waiting: true })).toEqual({ minutes: 180, agents: 2 });
});

test("a reply whose run began after the order had closed gets no stamp", async () => {
  expect(await closing({ opened: WEEKS, said: [2], began: 2, closed: 600 })).toBeUndefined();
});
