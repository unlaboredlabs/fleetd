// The "Done in …" stamp on the reply that closes an order (chat/closed.ts) is true of what the reply answers. An order
// left open for weeks and closed in a minute once read "Done in 445h 50m" under that minute's reply.
import { describe, expect, test } from "bun:test";
import { stampClosed } from "../src/hub/chat/closed.ts";
import { chat } from "../src/hub/chat/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { setRequested } from "../src/hub/leads/requested.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import type { ChangeState } from "../src/shared/contracts.ts";
import { PROJECT, testHub } from "./hub-helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-24T12:00:00Z");
const OPENED = NOW - 445 * HOUR - 50 * MIN;

/** An order opened at `opened`, asked for a minute before; every time in minutes before NOW, when its lead's run ends. */
function closing(o: {
  opened: number;
  /** The run that closes it began. */
  began: number;
  closed: number;
  agents?: [from: number, to: number | "open"][];
  /** When each of them got a computer and started, its `from` when absent; "never" for one that ended still waiting. */
  started?: (number | "never")[];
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
}) {
  const { hub, done } = testHub(NOW);
  try {
    const at = (min: number) => NOW - min * MIN;
    const event = (min: number, type: string, data: object) =>
      Number(hub.db.conn.query("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, ?, ?, ?)")
        .run(at(min), type, PROJECT.machineId, JSON.stringify(data)).lastInsertRowid);
    const records = new LeadRecords(hub.db);
    const text = "Search is slow";
    const { workstream } = records.workstreamCreate({ projectRef: PROJECT, title: text, text, channel: "lead", by: "lead", at: isoMs(at(o.opened)) });
    setRequested(hub.db, workstream, { basis: "chat", atMs: at(o.opened + 1) });
    const work = [...(o.agents ?? []).map(([from, to], i) => ["write", from, to, o.started?.[i] ?? from] as const), ...(o.reviews ?? []).map(([from, to]) => ["review", from, to, from] as const)];
    for (const [kind, from, to, started] of work) {
      hub.db.conn.run("INSERT INTO tasks (machine_id, project_id, workstream_id, state, data) VALUES (?1, ?2, ?3, 'done', ?4)",
        [PROJECT.machineId, PROJECT.projectId, workstream.workstreamId, JSON.stringify({ kind, createdAt: isoMs(at(from)), ...(started === "never" ? {} : { startedAt: isoMs(at(started)) }), ...(to === "open" ? {} : { endedAt: isoMs(at(to)) }) })]);
    }
    for (const [i, [from, to]] of (o.prs ?? []).entries()) {
      new ChangeRecords(hub.db).create({
        changeId: "", projectRef: PROJECT, repo: "acme/shop", prNumber: i + 1, prUrl: `https://github.com/acme/shop/pull/${i + 1}`, branch: "search",
        workstreamId: workstream.workstreamId, headSha: "abc", state: o.open ?? "merged", reviews: [], createdAt: isoMs(at(from)), updatedAt: isoMs(at(to)),
      });
    }
    const said = (o.said ?? []).map((min) => chat(hub).add(PROJECT, { author: "human", text: "And now?", createdMs: at(min), delivery: "delivered" }).message.messageId);
    for (const [from, to] of [...(o.turns ?? []), [o.opened + 1, o.opened - 1] as const].sort((a, b) => b[0] - a[0])) {
      event(from, "thread.started", { threadId: "lead-1" });
      event(to, "thread.completed", { threadId: "lead-1" });
    }
    const began = () => event(o.began, "thread.started", { threadId: "lead-1" });
    const closes = () => event(o.closed, "workstream.done", { projectId: PROJECT.projectId, data: { workstreamId: workstream.workstreamId } });
    if (o.closed > o.began) (closes(), began()); else (began(), closes());
    const reply = chat(hub).add(PROJECT, {
      author: "lead", text: `${o.named ? `[${said[0]}] ` : ""}Search is fast now.`, source: "lead:lead-1:b", createdMs: NOW - 1000,
      ...(o.waiting ? { reach: () => "waiting" as const } : {}),
    }).message;
    stampClosed(hub, PROJECT, "lead-1", event(0, "thread.completed", { threadId: "lead-1" }));
    const stamp = chat(hub).byId(reply.messageId)?.closed;
    return stamp && { minutes: stamp.ms / MIN, agents: stamp.agents };
  } finally {
    done();
  }
}

const WEEKS = (NOW - OPENED) / MIN;

describe("the closing reply's stamp", () => {
  test("counts from the message it answers when the order had come to rest", () => {
    const old: [number, number] = [WEEKS - 2, WEEKS - 60];
    // Asked today, closed a minute later with no agent.
    expect(closing({ opened: WEEKS, agents: [old], said: [2], began: 2, closed: 1 })).toEqual({ minutes: 1, agents: 0 });
    // Asked today, an agent of today did it, and the reply as it ended names the message, or none as most do.
    const today = { opened: WEEKS, agents: [old, [58, 5]] as [number, number][], said: [60], turns: [[60, 57]] as [number, number][], began: 4, closed: 1 };
    expect(closing({ ...today, named: true })).toEqual({ minutes: 59, agents: 1 });
    expect(closing(today)).toEqual({ minutes: 59, agents: 1 });
    // A second agent for a message sent while the first works doesn't start the time over.
    expect(closing({ ...today, agents: [old, [58, 5], [38, 6]], said: [60, 40], turns: [[60, 57], [40, 37]] })).toEqual({ minutes: 59, agents: 2 });
  });

  // Asked, two agents, and the lead woken as they ended.
  const usual = { opened: 180, agents: [[178, 40], [120, 20]] as [number, number][], began: 4, closed: 1 };

  test("keeps the order's whole time while its work goes on", () => {
    expect(closing(usual)).toEqual({ minutes: 180, agents: 2 });
    // "Any news?" while an agent works, named or not, or while the lead's closing turn runs.
    expect(closing({ ...usual, said: [30], named: true, turns: [[30, 29]] })).toEqual({ minutes: 180, agents: 2 });
    expect(closing({ ...usual, said: [3] })).toEqual({ minutes: 180, agents: 2 });
  });

  test("leaves out the time its agents only waited for a computer", () => {
    // Asked, then 7h 50m with its one agent waiting for a computer, eight minutes of work, and the close.
    const footer = { opened: 480, agents: [[479, 2]] as [number, number][], started: [10], began: 2, closed: 1 };
    expect(closing(footer)).toEqual({ minutes: 480 - 469, agents: 1 });
    // While another agent works, or a pull request is on the train, the wait is not all that goes on.
    expect(closing({ ...usual, started: [178, 45] })).toEqual({ minutes: 180, agents: 2 });
    expect(closing({ ...usual, agents: [[178, 100], [120, 20]], started: [178, 40] })).toEqual({ minutes: 120, agents: 2 });
    expect(closing({ ...usual, agents: [[178, 100], [120, 20]], started: [178, 40], prs: [[100, 30]] })).toEqual({ minutes: 180, agents: 2 });
    // One stopped before it ever got a computer.
    expect(closing({ ...usual, agents: [[178, 60]], started: ["never"] })).toEqual({ minutes: 180 - 118, agents: 1 });
    // One still waiting as the order closes, stopped just after or not yet.
    for (const to of [0.5, "open"] as const) {
      expect(closing({ ...usual, agents: [[178, 60], [5, to]], started: [178, "never"] })).toEqual({ minutes: 180 - 4, agents: 2 });
    }
    // One that started only after the close.
    expect(closing({ ...usual, agents: [[178, 60], [5, 0]], started: [178, 0.5] })).toEqual({ minutes: 180 - 4, agents: 2 });
  });

  test("keeps the order's whole time for a message sent while the train reviews its pull request, and doesn't count the review", () => {
    expect(closing({ ...usual, agents: [[178, 40]], reviews: [[40, 5]], said: [15], named: true, turns: [[15, 14]] })).toEqual({ minutes: 180, agents: 1 });
  });

  test("keeps the order's whole time for a message sent while its pull request waits on the train, or as the lead is about to be woken", () => {
    const pr = { ...usual, agents: [[178, 60]] as [number, number][], reviews: [[60, 40]] as [number, number][], prs: [[60, 5]] as [number, number][] };
    // In CI or the queue, no agent or review at work: the reply names the message, or none and its turn took it in.
    expect(closing({ ...pr, said: [15], named: true, turns: [[15, 14]] })).toEqual({ minutes: 180, agents: 1 });
    expect(closing({ ...pr, said: [5.5] })).toEqual({ minutes: 180, agents: 1 });
    // Sent back by CI, and a second agent started for the message.
    expect(closing({ ...pr, agents: [[178, 60], [28, 6]], open: "ci_failed", said: [30], turns: [[30, 27]] })).toEqual({ minutes: 180, agents: 2 });
    // The last work is over, the lead not yet woken.
    expect(closing({ ...pr, said: [4.5] })).toEqual({ minutes: 180, agents: 1 });
    expect(closing({ ...usual, agents: [[178, 40], [120, 5]], said: [4.5] })).toEqual({ minutes: 180, agents: 2 });
    // A pull request that landed weeks ago holds nothing back.
    expect(closing({ opened: WEEKS, prs: [[WEEKS - 60, WEEKS - 90]], said: [2], began: 2, closed: 1 })).toEqual({ minutes: 1, agents: 0 });
  });

  test("keeps the order's whole time when a message still waits behind the closing turn, whose reply answers none", () => {
    expect(closing({ ...usual, said: [4.5], waiting: true })).toEqual({ minutes: 180, agents: 2 });
  });

  test("isn't on a reply whose run began after the order had closed", () => {
    expect(closing({ opened: WEEKS, said: [2], began: 2, closed: 600 })).toBeUndefined();
  });
});
