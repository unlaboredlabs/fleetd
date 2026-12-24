// The "Done in …" stamp on the reply that closes an order (chat/closed.ts) is true of what the reply answers. An order
// left open for weeks and closed in a minute once read "Done in 445h 50m" under that minute's reply.
import { describe, expect, test } from "bun:test";
import { stampClosed } from "../src/hub/chat/closed.ts";
import { chat } from "../src/hub/chat/index.ts";
import { LeadRecords } from "../src/hub/leads/records.ts";
import { setRequested } from "../src/hub/leads/requested.ts";
import { isoMs } from "../src/hub/store/time.ts";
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
  agents?: [from: number, to: number][];
  /** The person's messages after the order opened, the closing reply naming the first when `named`. */
  said?: number[];
  named?: boolean;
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
    for (const [from, to] of o.agents ?? []) {
      hub.db.conn.run("INSERT INTO tasks (machine_id, project_id, workstream_id, state, data) VALUES (?1, ?2, ?3, 'done', ?4)",
        [PROJECT.machineId, PROJECT.projectId, workstream.workstreamId, JSON.stringify({ kind: "write", createdAt: isoMs(at(from)), endedAt: isoMs(at(to)) })]);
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
    // Asked today, an agent of today did it, and the reply names the message.
    expect(closing({ opened: WEEKS, agents: [old, [58, 5]], said: [60], named: true, turns: [[60, 57]], began: 4, closed: 1 }))
      .toEqual({ minutes: 59, agents: 1 });
  });

  test("keeps the order's whole time while its work goes on", () => {
    // Asked, two agents, and the lead woken as they ended.
    const usual = { opened: 180, agents: [[178, 40], [120, 5]] as [number, number][], began: 4, closed: 1 };
    expect(closing(usual)).toEqual({ minutes: 180, agents: 2 });
    // "Any news?" while an agent works, named or not, or while the lead's closing turn runs.
    expect(closing({ ...usual, said: [30], named: true, turns: [[30, 29]] })).toEqual({ minutes: 180, agents: 2 });
    expect(closing({ ...usual, said: [3] })).toEqual({ minutes: 180, agents: 2 });
  });

  test("isn't on a reply whose run began after the order had closed", () => {
    expect(closing({ opened: WEEKS, said: [2], began: 2, closed: 600 })).toBeUndefined();
  });
});
