// A workspace's database at a busy team's volume, for the hub's load bench (bench/hub-load.ts) and its budget tests:
// many bots, each with a lead, long chats, thousands of orders and tasks with their agents' threads, PRs on the train,
// requests, agents' messages, and an event log of hundreds of thousands. Rows go in through the hub's own writers
// where they are cheap enough (chat, requests, changes), and by SQL in the shapes those writers leave otherwise.
// Never the live hub's home: the caller gives a fresh one.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chat } from "../src/hub/chat/index.ts";
import { Requests } from "../src/hub/approvals/store.ts";
import { people } from "../src/hub/people/store.ts";
import { build } from "../src/hub/serve/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { ChangeRecords } from "../src/hub/train/records.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import type { ChatAuthor, ProjectRef } from "../src/shared/contracts.ts";
import { seedHubDb } from "./helpers.ts";

export type SeedSize = {
  bots: number;
  /** Orders per bot; each has 1 to 11 tasks (6 on average). */
  orders: number;
  /** Chat messages per bot. */
  chat: number;
  events: number;
};

/** A team of a year or so: 30 bots, 7,200 tasks, 1,200 orders, 60,000 chat messages, 500,000 events. */
export const BUSY: SeedSize = { bots: 30, orders: 40, chat: 2000, events: 500_000 };

export const MACHINE = "devbox";
const DAY = 86_400_000;

/** Deterministic, so two seeds of one size are the same data. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const WORDS =
  "the hub reads each order task agent branch merge train review chat message lead bot project settings panel sidebar status build test fix route event query index cache page sync socket window machine slot account usage desktop phone cloud".split(
    " ",
  );

function text(rand: () => number, words: number): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++) out.push(WORDS[Math.floor(rand() * WORDS.length)] as string);
  return out.join(" ");
}

export type Seeded = { hub: Hub; home: string; bots: ProjectRef[]; ownerPersonId: string; nowMs: number };

/**
 * Seeds `<home>/hub.sqlite` (a fresh home) to `size` and leaves the hub built over it open; the caller closes it
 * (`hub.db.close()`). `nowMs` is the newest row's time.
 */
export function seed(home: string, size: SeedSize = BUSY, nowMs = Date.now()): Seeded {
  if (!existsSync(join(home, "hub.sqlite"))) seedHubDb(home);
  const { hub } = build(home, { host: "127.0.0.1", port: 0 });
  const conn = hub.db.conn;
  conn.run("PRAGMA synchronous = OFF");
  const rand = rng(42);
  let phase = performance.now();
  const said = (what: string) => {
    if (process.env.SEED_VERBOSE) console.error(`seed: ${what} in ${((performance.now() - phase) / 1000).toFixed(1)} s`);
    phase = performance.now();
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const start = nowMs - 300 * DAY;
  const owner = people(hub).ensureOwner();
  const ownerPersonId = (owner as { personId?: string } | undefined)?.personId ?? conn.query<{ person_id: string }, []>("SELECT person_id FROM people LIMIT 1").get()?.person_id ?? "";

  store(hub).machineUpsert({ machineId: MACHINE, name: "devbox", nodeVersion: "0.0.0", lastSeenAt: iso(nowMs), status: "online" });

  const bots: ProjectRef[] = [];
  for (let b = 0; b < size.bots; b++) {
    const r = { machineId: MACHINE, projectId: `bot-${b.toString().padStart(2, "0")}` };
    bots.push(r);
    store(hub).projectsUpsertMany(MACHINE, [
      {
        machineId: MACHINE,
        projectId: r.projectId,
        title: `Bot ${b}`,
        workspaceRoot: `/home/me/bots/${r.projectId}`,
        lastActivityAt: iso(nowMs - b * 60_000),
        threads: { running: 0, idle: 0, failed: 0, waiting: 0 },
      } as never,
    ]);
    // Its repo, one of three the bots share, bound as a project with a GitHub origin is; each repo's first bot runs its train.
    const repoKey = `github.com/acme/repo-${b % 3}`;
    conn.query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES (?, ?, ?, 'main', ?)").run(MACHINE, r.projectId, repoKey, nowMs);
    conn
      .query("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key, base) VALUES (?1, ?2, ?3, ?1, ?2, ?4, 'main')")
      .run(MACHINE, r.projectId, `repo-${b % 3}`, repoKey);
    if (b < 3) conn.query("INSERT INTO trains (repo, machine_id, project_id, watch_since_ms) VALUES (?, ?, ?, ?)").run(`acme/repo-${b}`, MACHINE, r.projectId, start);
    const leadThread = `lead-${r.projectId}`;
    conn
      .query("INSERT INTO leads (machine_id, project_id, thread_id, started_at, last_wake_at, session_generation) VALUES (?, ?, ?, ?, ?, 1)")
      .run(MACHINE, r.projectId, leadThread, iso(start), iso(nowMs - b * 60_000));
    conn
      .query("INSERT INTO threads (machine_id, thread_id, project_id, last_progress_at, data) VALUES (?, ?, ?, ?, ?)")
      .run(
        MACHINE,
        leadThread,
        r.projectId,
        iso(nowMs - b * 60_000),
        JSON.stringify({
          machineId: MACHINE,
          projectId: r.projectId,
          threadId: leadThread,
          title: "lead",
          status: b < 5 ? "running" : "idle",
          headline: "",
          latestMessageTail: text(rand, 30),
          stale: false,
          asOf: iso(nowMs),
          lastProgressAt: iso(nowMs - b * 60_000),
        }),
      );
  }

  // Orders and their tasks, oldest first, each task with its agent's thread; the newest few still run.
  const insW = conn.query<{ n: number }, [string, string, string]>(
    "INSERT INTO workstreams (machine_id, project_id, state, data) VALUES (?, ?, ?, '{}') RETURNING n",
  );
  const setW = conn.query("UPDATE workstreams SET data = ? WHERE n = ?");
  const insT = conn.query<{ n: number }, [string, string, string, string, string | null, string | null]>(
    "INSERT INTO tasks (machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES (?, ?, ?, ?, ?, ?, '{}') RETURNING n",
  );
  const setT = conn.query("UPDATE tasks SET data = ?, full_result = ? WHERE n = ?");
  const insTh = conn.query("INSERT INTO threads (machine_id, thread_id, project_id, last_progress_at, last_run_status, data) VALUES (?, ?, ?, ?, ?, ?)");
  const insTT = conn.query("INSERT INTO task_threads (machine_id, thread_id, n) VALUES (?, ?, ?)");
  const totalOrders = size.bots * size.orders;
  const taskIds: { taskId: string; workstreamId: string; r: ProjectRef }[] = [];
  hub.db.transaction(() => {
    for (let o = 0; o < totalOrders; o++) {
      const r = bots[o % size.bots] as ProjectRef;
      const at = start + Math.floor(((nowMs - start) * o) / totalOrders);
      const recent = o >= totalOrders - size.bots * 2;
      const state = recent ? "open" : rand() < 0.9 ? "done" : "stopped";
      const n = (insW.get(MACHINE, r.projectId, state) as { n: number }).n;
      const workstreamId = `W${n}`;
      const title = text(rand, 6);
      setW.run(
        JSON.stringify({
          workstreamId,
          projectRef: r,
          title,
          source: { channel: "app", by: "human" },
          state,
          createdAt: iso(at),
          updatedAt: iso(at + 3_600_000),
          headline: text(rand, 12),
          brief: { goal: text(rand, 40), why: text(rand, 30), pointers: [text(rand, 10)], constraints: [text(rand, 20)], doneWhen: [text(rand, 15)] },
        }),
        n,
      );
      const count = 1 + Math.floor(rand() * 11);
      for (let k = 0; k < count; k++) {
        const running = recent && k === count - 1;
        const tState = running ? "running" : state === "open" ? "done" : state === "done" ? "done" : rand() < 0.5 ? "cancelled" : "failed";
        const tAt = at + k * 600_000;
        const threadId = `t${o}-${k}`;
        const ended = running ? null : iso(tAt + 1_800_000);
        const tn = (insT.get(MACHINE, r.projectId, workstreamId, tState, threadId, ended) as { n: number }).n;
        const taskId = `T${tn}`;
        taskIds.push({ taskId, workstreamId, r });
        const resultText = text(rand, 150);
        setT.run(
          JSON.stringify({
            taskId,
            projectRef: r,
            workstreamId,
            title: text(rand, 7),
            kind: k % 4 === 3 ? "review" : "write",
            prompt: text(rand, 450),
            profile: "high",
            state: tState,
            attempt: 1,
            createdAt: iso(tAt),
            startedAt: iso(tAt + 1000),
            threadRef: { machineId: MACHINE, threadId },
            branch: `fleetd/${taskId}-${title.split(" ").slice(0, 4).join("-")}`,
            base: { ref: "origin/main", sha: "abc1234def", fetchedAt: iso(tAt) },
            ...(ended ? { endedAt: ended, result: { summary: resultText.slice(0, 600), prUrl: `https://github.com/acme/repo/pull/${tn}` } } : {}),
            paths: ["src/hub/**", "app/desktop/src/**"],
          }),
          ended ? text(rand, 600) : null,
          tn,
        );
        insTh.run(
          MACHINE,
          threadId,
          r.projectId,
          iso(tAt + 1_800_000),
          running ? "running" : "completed",
          JSON.stringify({
            machineId: MACHINE,
            projectId: r.projectId,
            threadId,
            title: text(rand, 6),
            status: running ? "running" : "idle",
            headline: text(rand, 10),
            latestMessageTail: text(rand, 80),
            stale: false,
            asOf: iso(tAt + 1_800_000),
            lastProgressAt: iso(tAt + 1_800_000),
          }),
        );
        insTT.run(MACHINE, threadId, tn);
      }
    }
  });

  said("orders and tasks");
  // PRs on the train: one per task, on three repos the bots share, nearly all merged long ago.
  const changes = new ChangeRecords(hub.db);
  hub.db.transaction(() => {
    for (const [i, t] of taskIds.entries()) {
      const pr = Number(t.taskId.slice(1));
      const repoN = (Number(t.r.projectId.slice(4)) % 3) + 1;
      changes.create({
        changeId: "X0",
        branch: `fleetd/${t.taskId}`,
        createdAt: iso(nowMs - DAY),
        updatedAt: iso(nowMs - DAY),
        headSha: "0123456789abcdef0123456789abcdef01234567",
        prNumber: pr,
        prUrl: `https://github.com/acme/repo-${repoN - 1}/pull/${pr}`,
        projectRef: t.r,
        repo: `acme/repo-${repoN - 1}`,
        reviews: [],
        state: i < taskIds.length - 300 || rand() < 0.9 ? "merged" : "queued",
        taskId: t.taskId,
        workstreamId: t.workstreamId,
      } as never);
    }
  });

  said("changes");
  // Requests: mostly settled questions, a few open.
  const requests = new Requests(hub.db);
  hub.db.transaction(() => {
    for (let i = 0; i < 2000; i++) {
      const r = bots[i % size.bots] as ProjectRef;
      requests.create({
        projectRef: r,
        kind: "approval",
        text: text(rand, 25),
        gated: { argv: ["gh", "pr", "merge", String(i)], class: "irreversible", reason: text(rand, 12), timeoutSec: 600 },
        at: iso(start + i * 3_600_000),
        atMs: start + i * 3_600_000,
      } as never);
    }
    conn.run("UPDATE requests SET state = 'ran', data = json_set(data, '$.state', 'ran') WHERE n % 20 != 0");
  });

  said("requests");
  // Agents' messages to each other, with their receipts.
  const insM = conn.query<{ n: number }, [string, string, string, string, string, number]>(
    "INSERT INTO agent_messages (machine_id, project_id, from_task, from_title, text, sent_ms) VALUES (?, ?, ?, ?, ?, ?) RETURNING n",
  );
  const insTo = conn.query("INSERT INTO agent_message_to (message_n, pos, task_id, title, outcome, at_ms) VALUES (?, 0, ?, ?, 'delivered', ?)");
  hub.db.transaction(() => {
    for (let i = 0; i < 6000; i++) {
      const from = taskIds[Math.floor(rand() * taskIds.length)] as (typeof taskIds)[number];
      const to = taskIds[Math.floor(rand() * taskIds.length)] as (typeof taskIds)[number];
      const ms = start + Math.floor(((nowMs - start) * i) / 6000);
      const m = (insM.get(MACHINE, from.r.projectId, from.taskId, text(rand, 5), text(rand, 60), ms) as { n: number }).n;
      insTo.run(m, to.taskId, text(rand, 5), ms);
    }
  });

  said("agent messages");
  // Long chats, through the chat's own writer: the person, the lead's replies, the odd system line.
  const c = chat(hub);
  const endRun = conn.query("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, 'thread.completed', ?, ?)");
  hub.db.transaction(() => {
    for (const r of bots) {
      for (let i = 0; i < size.chat; i++) {
        const roll = rand();
        const author: ChatAuthor = roll < 0.4 ? "human" : roll < 0.95 ? "lead" : "system";
        const words = author === "lead" ? 40 + Math.floor(rand() * 200) : 5 + Math.floor(rand() * 40);
        const createdMs = nowMs - (size.chat - i) * 300_000;
        c.add(r, {
          author,
          text: text(rand, words),
          createdMs,
          ...(author === "human" ? { person: { personId: ownerPersonId, name: "Owner" }, delivery: "queued" } : {}),
        } as never);
        // The lead's run ends after its reply, as a real lead's does.
        if (author === "lead") {
          const threadId = `lead-${r.projectId}`;
          const at = new Date(createdMs + 1000).toISOString();
          endRun.run(createdMs + 1000, MACHINE, JSON.stringify({ at, type: "thread.completed", machineId: MACHINE, projectId: r.projectId, threadId, summary: "lead run ended", data: {} }));
        }
      }
    }
  });

  said("chat");
  // The event log: mostly agents' thread events, then tasks', orders', chat and the rest, spread over 30 days.
  const kinds: [number, string][] = [
    [0.45, "thread.progress"],
    [0.6, "thread.completed"],
    [0.68, "task.started"],
    [0.74, "task.ended"],
    [0.8, "chat.message"],
    [0.85, "workstream.state"],
    [0.9, "lead.woken"],
    [0.94, "usage.updated"],
    [0.97, "change.state"],
    [1, "agent.messaged"],
  ];
  const insE = conn.query("INSERT INTO events (created_ms, type, machine_id, data) VALUES (?, ?, ?, ?)");
  const from = nowMs - 29 * DAY;
  hub.db.transaction(() => {
    for (let i = 0; i < size.events; i++) {
      const roll = rand();
      const type = (kinds.find(([p]) => roll < p) as [number, string])[1];
      const ms = from + Math.floor(((nowMs - from) * i) / size.events);
      const t = taskIds[Math.floor(rand() * taskIds.length)] as (typeof taskIds)[number];
      const event = {
        at: iso(ms),
        type,
        machineId: MACHINE,
        projectId: t.r.projectId,
        threadId: `t-${i % 5000}`,
        summary: text(rand, 12),
        data: { taskId: t.taskId, workstreamId: t.workstreamId, detail: text(rand, 20) },
      };
      insE.run(ms, type, MACHINE, JSON.stringify(event));
    }
  });
  said("events");
  conn.run("PRAGMA wal_checkpoint(TRUNCATE)");
  return { hub, home, bots, ownerPersonId, nowMs };
}
