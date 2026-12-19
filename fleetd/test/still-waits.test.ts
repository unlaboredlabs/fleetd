// A done task still waits while its ask_lead question is open, in an open order: its lane is idle, saying so.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { stillWaitingReason } from "../src/hub/orders/cards.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { isoMs } from "../src/hub/store/time.ts";
import { stillWaiting } from "../src/hub/tasks/still_waits.ts";
import { TaskRecords } from "../src/hub/tasks/records.ts";
import { testHub } from "./screens_helpers.ts";

test("upgrade clears stale asks for plain and previously named replies, using the original queue time", () => {
  const db = new Database(":memory:", { strict: true });
  try {
    const at = MIGRATIONS.findIndex((migration) => migration.name.endsWith("_answered_task_questions"));
    migrate(db, MIGRATIONS.slice(0, at));
    const sent = Date.parse("2026-12-18T22:00:21.123Z");
    const reply = (task: string, by: string, stage: string, seen = false) => {
      const data = { queuedAt: isoMs(sent), ...(seen ? { seenAt: isoMs(sent + 500) } : {}) };
      db.run(`INSERT INTO steers (task_id, workstream_id, machine_id, thread_id, run_id, by, mode, stage, queued_ms, data)
              VALUES (?, 'W1', 'devbox', 'thread', 'run', ?, 'queue', ?, ?, ?)`, [task, by, stage, sent + 500, JSON.stringify(data)]);
    };
    for (const task of ["T1", "T2", "T3", "T4", "T5", "T6"]) {
      db.run("INSERT INTO task_questions VALUES (?, 'old', ?, 'Which build?')", [task, sent - 1]);
    }
    db.run("INSERT INTO task_questions VALUES ('T1', 'new', ?, 'Which host?')", [sent]);
    reply("T1", "lead", "acknowledged");
    reply("T2", "key:human", "unacknowledged", true);
    reply("T3", "agent:T1", "acknowledged");
    reply("T4", "lead", "delivered");
    reply("T5", "lead", "failed");
    reply("T6", "lead", "acknowledged");
    db.run("UPDATE steers SET answer_to = 'already-answered' WHERE task_id = 'T6'");
    migrate(db, MIGRATIONS);
    expect(db.query("SELECT task_id, question_id FROM task_questions ORDER BY task_id").values()).toEqual([
      ["T1", "new"], ["T3", "old"], ["T4", "old"], ["T5", "old"],
    ]);
  } finally {
    db.close();
  }
});

test("upgrade keeps a newer independent ask when a named reply's original ask still exists", () => {
  const db = new Database(":memory:", { strict: true });
  try {
    const at = MIGRATIONS.findIndex((migration) => migration.name.endsWith("_answered_task_questions"));
    migrate(db, MIGRATIONS.slice(0, at));
    for (const stage of ["queued", "delivered", "unacknowledged"]) {
      db.run("INSERT INTO task_questions VALUES (?, 'first', 1000, 'Which build?'), (?, 'second', 2000, 'Which host?')", [stage, stage]);
      db.run(`INSERT INTO steers (task_id, workstream_id, machine_id, thread_id, run_id, by, mode, stage, queued_ms, delivered_ms, data, answer_to)
              VALUES (?, 'W1', 'devbox', 'thread', 'run', 'lead', 'queue', ?, 3000, ?, ?, 'first')`,
        [stage, stage, stage === "queued" ? null : 4000, JSON.stringify({ queuedAt: isoMs(3000) })]);
    }
    migrate(db, MIGRATIONS);
    const pending = () => db.query("SELECT task_id, question_id FROM pending_task_questions ORDER BY task_id, question_id").values();
    expect(pending()).toEqual([["delivered", "second"], ["queued", "second"], ["unacknowledged", "second"]]);
    db.run("UPDATE steers SET stage = 'failed' WHERE stage = 'delivered'");
    db.run("UPDATE steers SET stage = 'withdrawn' WHERE stage = 'queued'");
    expect(pending()).toEqual([
      ["delivered", "first"], ["delivered", "second"], ["queued", "first"], ["queued", "second"], ["unacknowledged", "second"],
    ]);
  } finally {
    db.close();
  }
});

test("a done task with an unanswered ask_lead question still waits, on its lead's answer, while its order is open", () => {
  const { hub, clock, done } = testHub();
  try {
    const db = hub.db.conn;
    const order = (state: string) =>
      `W${db.query<{ n: number }, [string]>("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES ('devbox', 'p1', ?, '{}') RETURNING n").get(state)!.n}`;
    const open = order("open");
    const closed = order("done");
    const at = isoMs(clock.ms);
    const task = (workstreamId: string, state: "done" | "running" = "done") =>
      TaskRecords.create(db, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId, kind: "write", state,
        title: "t", prompt: "", attempt: 1, createdAt: at, ...(state === "done" ? { endedAt: at } : {}),
      }).taskId;
    const asking = task(open);
    const both = task(open);
    const stale = task(closed);
    const running = task(open, "running");
    const answered = task(open);
    const ask = (taskId: string, id: string) =>
      db.query("INSERT INTO task_questions (task_id, question_id, asked_ms, question) VALUES (?, ?, ?, 'Which build?')").run(taskId, id, clock.ms);
    for (const t of [asking, both, stale, running, answered]) ask(t, `q-${t}`);
    db.query("INSERT INTO ci_waits (task_id, url, created_ms) VALUES (?, ?, ?)").run(both, "https://github.com/acme/app/pull/7", clock.ms);
    db.query("DELETE FROM task_questions WHERE task_id = ?").run(answered);

    const still = stillWaiting(db, at);
    expect([...still.keys()].sort()).toEqual([asking, both].sort());
    expect(still.get(asking)?.waits).toEqual({ ci: [], asked: true });
    expect(stillWaitingReason(still.get(asking)!.waits)).toBe("waiting on its lead's answer");
    // Its lead's answer comes first: nothing else of its goes on without it.
    expect(stillWaitingReason(still.get(both)!.waits)).toBe("waiting on its lead's answer");
    expect(still.get(both)?.waits.ci).toHaveLength(1);
  } finally {
    done();
  }
});

test("a done task waiting on its PR's checks says how far they have got, as the hub last read them", () => {
  const { hub, clock, done } = testHub();
  try {
    const db = hub.db.conn;
    const open = `W${db.query<{ n: number }, []>("INSERT INTO workstreams (machine_id, project_id, state, data) VALUES ('devbox', 'p1', 'open', '{}') RETURNING n").get()!.n}`;
    const at = isoMs(clock.ms);
    const task = () =>
      TaskRecords.create(db, {
        taskId: "", projectRef: { machineId: "devbox", projectId: "p1" }, workstreamId: open, kind: "write", state: "done",
        title: "t", prompt: "", attempt: 1, createdAt: at, endedAt: at,
      }).taskId;
    const read = task();
    const unread = task();
    const wait = (taskId: string, url: string, progress: string | null, merged: string | null = null) =>
      db.query("INSERT INTO ci_waits (task_id, url, created_ms, merged, progress) VALUES (?, ?, ?, ?, ?)").run(taskId, url, clock.ms, merged, progress);
    wait(read, "https://github.com/acme/app/pull/7", "7/12");
    wait(read, "https://github.com/acme/app/pull/8", "1/3");
    wait(unread, "https://github.com/acme/app/pull/9", null);

    const still = stillWaiting(db, at);
    // Each wait's own progress beside its URL, never summed over another PR's.
    expect(stillWaitingReason(still.get(read)!.waits)).toBe(
      "waiting on wait_ci for https://github.com/acme/app/pull/7 (7 of 12 checks done), https://github.com/acme/app/pull/8 (1 of 3 checks done)",
    );
    expect(stillWaitingReason(still.get(unread)!.waits)).toBe("waiting on wait_ci for https://github.com/acme/app/pull/9");
  } finally {
    done();
  }
});

test("too many wait_ci's to list in a lane's reason are counted by kind, never cut mid-URL", () => {
  const pr = (n: number) => `https://github.com/unlaboredlabs/fleetd/pull/${n}`;
  const ci = [...[3040, 3041, 3042].map((n) => `${pr(n)} (until it merges)`), `${pr(3043)} (7 of 12 checks done)`, "https://github.com/unlaboredlabs/fleetd/actions/runs/123456"];
  expect(stillWaitingReason({ ci })).toBe("waiting on wait_ci for 5 waits (3 merges, 1 on checks, 1 run)");
  // Two that fit are still each named.
  expect(stillWaitingReason({ ci: ci.slice(0, 2) })).toBe(`waiting on wait_ci for ${pr(3040)} (until it merges), ${pr(3041)} (until it merges)`);
});
