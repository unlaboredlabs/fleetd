// Urgent incidents keep one owner until recovery is proven (leads/incident_rules.ts, leads/incident.ts). Replays the
// 2026-12-12 disk incident's documented timeline on a synthetic hub with a fake clock, before and after: the old
// stalled-order rule says nothing for 30 minutes and wakes nobody; an incident order's stalled step reaches its lead
// 5 minutes in, once, across a restart. No timers, no live data.
import { describe, expect, test } from "bun:test";
import { Hub } from "../src/hub/api/hub.ts";
import { decodeFrame } from "../src/hub/lead_calls/decode.ts";
import { leadWakes, type Trigger } from "../src/hub/api/leads.ts";
import { renderLeadDigest } from "../src/hub/leads/digest.ts";
import { incidentStalls, wakeStalledIncidents } from "../src/hub/leads/incident.ts";
import { INCIDENT_STALL_MS, incidentStall, type IncidentMotion } from "../src/hub/leads/incident_rules.ts";
import { stalledLines } from "../src/hub/leads/stalled.ts";
import { workstreams } from "../src/hub/leads/workstreams.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import type { Brief, Change, ProjectRef, Workstream } from "../src/shared/contracts.ts";
import { kit, project } from "./work-kit.ts";

const P: ProjectRef = { machineId: "devbox", projectId: "shop" };
const at = (hms: string) => Date.parse(`2026-12-12T${hms}.000Z`);
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

const incident: Brief = {
  goal: "Hosted starts stop failing on low local disk",
  why: "Agents can't start: the disk gate refuses them.",
  pointers: [],
  constraints: [],
  doneWhen: ["A hosted start that was refused for disk starts"],
  incident: { report: "Agents stuck: starts refused, computer out of disk", retry: "Start a hosted agent and see it start" },
};
const plain: Brief = { ...incident, incident: undefined } as Brief;
delete (plain as { incident?: unknown }).incident;

/** A synthetic hub at the report's time, its lead's wakes recorded. */
function setup(nowMs = at("10:55:44")) {
  const k = kit(nowMs);
  project(k.hub, P, { title: "Shop" });
  const wakes: Trigger[] = [];
  leadWakes(k.hub).trigger = (_r, t) => void wakes.push(t);
  const ws = workstreams(k.hub);
  const open = (brief: Brief) => {
    const { workstreamId } = ws.open({ projectRef: P, text: brief.incident?.report ?? "work", clientRequestId: crypto.randomUUID(), channel: "app", by: "human" }, undefined, "person");
    ws.briefCreate(P, workstreamId, brief);
    return workstreamId;
  };
  let n = 0;
  /** A task row of the order as the tasks area keeps it. */
  const task = (workstreamId: string, state: string, createdMs: number, endedMs?: number) => {
    const row = k.hub.db.conn
      .query<{ n: number }, [string, string, string, string, string | null]>(
        "INSERT INTO tasks (machine_id, project_id, workstream_id, state, ended_at, data) VALUES (?, ?, ?, ?, ?, '{}') RETURNING n",
      )
      .get(P.machineId, P.projectId, workstreamId, state, endedMs === undefined ? null : iso(endedMs))!;
    k.hub.db.conn.query("UPDATE tasks SET data = ? WHERE n = ?").run(JSON.stringify({ taskId: `T${row.n}`, createdAt: iso(createdMs) }), row.n);
    n = row.n;
    return {
      id: `T${row.n}`,
      set: (s: string, endMs?: number) =>
        k.hub.db.conn.query("UPDATE tasks SET state = ?, ended_at = ? WHERE n = ?").run(s, endMs === undefined ? null : iso(endMs), row.n),
    };
  };
  const change = (workstreamId: string, state: Change["state"], updatedMs: number, lastError?: string) =>
    new ChangeRecords(k.hub.db).create({
      changeId: "X0",
      branch: "fleetd/fix",
      createdAt: iso(updatedMs),
      updatedAt: iso(updatedMs),
      headSha: "0123456789abcdef0123456789abcdef01234567",
      prNumber: 7 + n,
      prUrl: `https://github.com/acme/shop/pull/${7 + n}`,
      projectRef: P,
      repo: "acme/shop",
      reviews: [],
      state,
      workstreamId,
      ...(lastError ? { lastError } : {}),
    } as never);
  const order = (id: string) => JSON.parse(k.hub.db.all<{ data: string }>("SELECT data FROM workstreams WHERE n = ?", [Number(id.slice(1))])[0]!.data) as Workstream;
  /** Ticks the hub's check every minute of fake time up to `untilMs`: the wakes each tick sent. */
  const run = (untilMs: number, hub: Hub = k.hub) => {
    const sent: { atMs: number; text: string }[] = [];
    while (k.clock.ms + MIN <= untilMs) {
      k.clock.ms += MIN;
      for (const s of wakeStalledIncidents(hub)) sent.push({ atMs: k.clock.ms, text: s.line });
    }
    k.clock.ms = untilMs;
    return sent;
  };
  return { ...k, wakes, ws, open, task, change, order, run };
}

describe("the rule", () => {
  const m = (extra: Partial<IncidentMotion>): IncidentMotion => ({ workstreamId: "W1", lastMovedMs: 0, running: false, waiting: false, ...extra });

  test("each step stalls at 5 minutes, not before, and names what to do", () => {
    expect(incidentStall(m({}), INCIDENT_STALL_MS - 1)).toBeUndefined();
    expect(incidentStall(m({}), INCIDENT_STALL_MS)).toMatchObject({ step: "idle", sinceMs: 0, key: "W1:idle:0" });
    expect(incidentStall(m({ running: true, queuedSinceMs: 10 }), INCIDENT_STALL_MS + 10)?.step).toBe("unstarted");
    expect(incidentStall(m({ failedAtMs: 0 }), INCIDENT_STALL_MS)?.line).toContain("its last agent failed");
    expect(incidentStall(m({ handedBackAtMs: 0, failedAtMs: 0 }), INCIDENT_STALL_MS)?.step).toBe("handback");
    const merged = incidentStall(m({ mergedAtMs: 0 }), INCIDENT_STALL_MS)!;
    expect(merged.step).toBe("unverified");
    expect(merged.line).toContain("no retry has shown the reported action succeeding");
  });

  test("moving work and a wait on a person never stall; a recurrence brings the step back at once", () => {
    expect(incidentStall(m({ running: true }), 10 * INCIDENT_STALL_MS)).toBeUndefined();
    expect(incidentStall(m({ waiting: true, queuedSinceMs: 0 }), 10 * INCIDENT_STALL_MS)).toBeUndefined();
    const again = incidentStall(m({ lastMovedMs: 1000, recurredAtMs: 2000 }), 3000)!;
    expect(again).toMatchObject({ step: "idle", recurred: true, key: "W1:idle:1000:r2000" });
    expect(again.line).toContain("the same failure was reported again");
    // A recurrence while its work runs is the running agents' news, not a stall.
    expect(incidentStall(m({ running: true, recurredAtMs: 2000 }), 3000)).toBeUndefined();
  });
});

describe("the disk incident's timeline, replayed", () => {
  test("before: no line for 30 minutes and no wake; after: the lead is woken 5 minutes into each stalled step, once", () => {
    const k = setup();
    // 10:56:46 the lead opens the order and assigns the first reader, which starts 11:06:52 and reports 11:11:11.
    k.clock.ms = at("10:56:46");
    const w = k.open(incident);
    const reader = k.task(w, "queued", at("10:56:46"));
    const woken = k.run(at("11:06:52"));
    reader.set("running");
    woken.push(...k.run(at("11:11:11")));
    reader.set("done", at("11:11:11"));
    // The documented gap: nothing assigned until 12:02:31.
    woken.push(...k.run(at("12:02:31")));

    // Before, the stalled-order rule alone (current main): one line from 11:41, read only if something else wakes the lead.
    const old = (ms: number) => stalledLines(k.hub.db, P, [k.order(w)], [], ms);
    expect(old(at("11:41:11"))).toEqual([]);
    expect(old(at("11:41:12"))).toEqual([`${w} open, nothing running since 2026-12-12 11:11 UTC`]);

    // After: the unstarted reader at 11:01:46 (+5:00) and the idle order after its result at 11:16:11 (+5:00), once each.
    expect(woken.map((x) => [iso(x.atMs).slice(11, 19), x.text.match(/\((\w+)\)/)?.[1]])).toEqual([
      ["11:01:46", "unstarted"],
      ["11:16:11", "idle"],
    ]);
    expect(k.wakes).toHaveLength(2);
    expect(k.wakes.every((t) => t.kind === "line" && t.line === "incident" && t.workstreamId === w)).toBe(true);
    // Result to the lead's wake: 5:00 (at most 6:00 on the hub's one-minute check), against 51:20 to the next
    // assignment with no wake at all.
    expect((woken[1]!.atMs - at("11:11:11")) / 1000).toBe(300);
  });

  test("a restart neither repeats a wake nor loses one that came due while it was down", () => {
    const k = setup(at("11:11:11"));
    const w = k.open(incident);
    expect(k.run(at("11:17:00"))).toHaveLength(1);
    // The same database under a fresh hub, as after a restart: nothing new to say.
    const again = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, k.hub.db, k.clock);
    leadWakes(again).trigger = (_r, t) => void k.wakes.push(t);
    expect(k.run(at("11:40:00"), again)).toEqual([]);
    // Down while a new step began and passed 5 minutes: the first tick after says it.
    k.task(w, "failed", at("11:20:00"), at("11:21:00"));
    k.clock.ms = at("11:30:00");
    expect(wakeStalledIncidents(again).map((s) => s.step)).toEqual(["owner_failed"]);
    expect(wakeStalledIncidents(again)).toEqual([]);
    expect(k.wakes).toHaveLength(2);
  });
});

describe("hub facts", () => {
  test("a done agent's wait_ci is a wait, a PR handed back with nothing running is a stall, a stopped order is final", () => {
    const k = setup();
    const w = k.open(incident);
    const writer = k.task(w, "done", at("10:56:00"), at("10:57:00"));
    k.hub.db.conn.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)").run(writer.id, "https://github.com/acme/shop/pull/1", at("10:57:00"));
    expect(k.run(at("11:30:00"))).toEqual([]);
    k.hub.db.conn.query("DELETE FROM ci_waits").run();
    k.change(w, "ci_failed", at("11:30:00"));
    expect(k.run(at("11:36:00")).map((x) => x.text)).toEqual([expect.stringContaining("(handback)")]);

    const stopped = k.open(incident);
    k.hub.db.conn.query("UPDATE workstreams SET state = 'stopped' WHERE n = ?").run(Number(stopped.slice(1)));
    expect(k.run(at("12:30:00")).filter((x) => x.text.startsWith(stopped))).toEqual([]);
  });

  test("an ordinary order keeps the 30-minute rule; an incident's digest says owner, retry and its stall once", () => {
    const k = setup();
    const w = k.open(incident);
    const other = k.open(plain);
    k.clock.ms = at("11:40:00");
    expect(wakeStalledIncidents(k.hub).map((s) => s.workstreamId)).toEqual([w]);
    const open = [k.order(w), k.order(other)];
    const incidents = incidentStalls(k.hub.db, open, [], k.clock.ms);
    const digest = renderLeadDigest({
      projectRef: P,
      title: "Shop",
      at: iso(k.clock.ms),
      workstreams: open,
      openRequests: [],
      decisions: [],
      facts: new Map(),
      stalled: [...incidents.map((s) => s.line), ...stalledLines(k.hub.db, P, [k.order(other)], [], k.clock.ms)],
    });
    expect(digest).toContain(`urgent incident, yours until its retry succeeds: reported "Agents stuck: starts refused, computer out of disk"; retry: Start a hosted agent`);
    expect(digest).toContain(`${w} urgent incident stalled (idle)`);
    expect(digest).toContain(`${other} open, nothing running since`);
    expect(digest.match(new RegExp(`${w} open, nothing running`, "g"))).toBeNull();
  });
});

describe("recurrence and recovery", () => {
  test("the same failure again folds into the order, says its stalled step at once and isn't woken for twice", () => {
    const k = setup();
    const w = k.open(incident);
    k.task(w, "done", at("10:56:00"), at("10:58:00"));
    k.clock.ms = at("11:00:00");
    const before = k.hub.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM workstreams")[0]!.n;
    const answer = k.ws.briefCreate(P, w, incident, undefined, true);
    expect(answer.next).toContain("Recorded the recurrence");
    expect(answer.next).toContain(`${w} urgent incident stalled (idle)`);
    expect(answer.next).toContain("the same failure was reported again at 11:00:00 UTC");
    expect(k.hub.db.all<{ n: number }>("SELECT COUNT(*) AS n FROM workstreams")[0]!.n).toBe(before);
    expect(k.order(w).recurredAt).toBe(iso(at("11:00:00")));
    // The lead heard it in the answer: the check doesn't wake it for the same again.
    expect(k.run(at("11:02:00"))).toEqual([]);
    expect(k.wakes).toEqual([]);
    // An edit that leaves `incident` out keeps it, and so does a recurrence without it.
    k.ws.briefCreate(P, w, plain);
    expect(k.order(w).brief?.incident).toEqual(incident.incident!);
    expect(k.ws.briefCreate(P, w, plain, undefined, true).next).toContain("Recorded the recurrence");
    expect(k.order(w).brief?.incident).toEqual(incident.incident!);
    // Recurrence is for an incident order only.
    const other = k.open(plain);
    expect(() => k.ws.briefCreate(P, other, plain, undefined, true)).toThrow("is no incident order");
  });

  test("a merge alone doesn't close an incident: recovered or blocker, one of them, and the answer says which", async () => {
    const k = setup();
    const w = k.open(incident);
    k.task(w, "done", at("10:56:00"), at("11:10:00"));
    k.change(w, "merged", at("11:12:00"));
    expect(k.run(at("11:18:00")).map((x) => x.text)).toEqual([expect.stringContaining("(unverified)")]);
    await expect(k.ws.close(P, w, "the fix merged", "lead:devbox/shop")).rejects.toThrow("close it with recovered or blocker");
    await expect(k.ws.close(P, w, "x", "lead", { recovered: "a", blocker: "b" })).rejects.toThrow("one of them");
    k.clock.ms = at("11:25:00");
    const closed = await k.ws.close(P, w, "hosted starts work again", "lead:devbox/shop", { recovered: "Started a hosted agent at 11:24; it ran" });
    expect(closed.next).toContain("Tell the person what worked: Started a hosted agent at 11:24; it ran");
    expect(k.order(w).recovery).toEqual({ at: iso(at("11:25:00")), recovered: "Started a hosted agent at 11:24; it ran" });

    const blocked = k.open(incident);
    const held = await k.ws.close(P, blocked, "needs a bigger disk", "lead", { blocker: "The disk floor needs a person's approval to change" });
    expect(held.next).toContain("it is not recovered, and what still blocks it");
    expect(k.order(blocked).recovery?.blocker).toBe("The disk floor needs a person's approval to change");
    // An ordinary order closes as before.
    expect((await k.ws.close(P, k.open(plain), "done", "lead")).next).toStartWith("Closed.");
  });
});

test("the lead's calls keep incident, recurred and recovered through the contract's decode", () => {
  const call = (c: Record<string, unknown>) => decodeFrame({ id: "c1", cwd: "/home/me/shop", call: c as never }).call as Record<string, unknown>;
  const brief = call({ op: "brief_create", workstreamId: "W3", recurred: true, brief: incident });
  expect(brief.recurred).toBe(true);
  expect((brief.brief as Brief).incident).toEqual(incident.incident!);
  expect(call({ op: "close", workstreamId: "W3", why: "works again", recovered: "it started" }).recovered).toBe("it started");
  expect(call({ op: "close", workstreamId: "W3", why: "blocked", blocker: "needs approval" }).blocker).toBe("needs approval");
});
