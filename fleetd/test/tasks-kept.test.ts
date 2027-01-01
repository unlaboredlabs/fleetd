// What the workspace keeps of a finished agent (hub/tasks/kept_rules.ts, steps_kept.ts): its newest steps, read by
// agent_work once its node is gone, and a writer's changed files and own commits on its result.
import { expect, test } from "bun:test";
import { slots } from "../src/hub/slots/index.ts";
import { events } from "../src/hub/store/events.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { KeptSteps } from "../src/hub/tasks/steps_kept.ts";
import { COMMAND_BUILTINS, COMMAND_PROGRAMS } from "../src/managed/vm/programs.ts";
import type { Task, ThreadRef, WorkStep } from "../src/shared/contracts.ts";
import { commandPlace } from "../src/shared/managed/placement.ts";
import { GIB, P, tasksKit, until } from "./tasks-kit.ts";
import { AT, key } from "./work-kit.ts";

const step = (n: number, text = `step ${n}`): WorkStep =>
  ({ kind: "message", id: `m${String(n).padStart(4, "0")}`, at: new Date(Date.parse(AT) + n * 1000).toISOString(), role: "assistant", text }) as WorkStep;
/** Steps 1..n, newest first, as the node's view pages them. */
const newestFirst = (n: number) => Array.from({ length: n }, (_, i) => step(n - i));

test("a writer's end keeps its steps, files and commits; agent_work reads them with its node gone", async () => {
  const k = tasksKit();
  void k.t.run();
  const writer = await k.spawn("add the page", "write");
  const thread = writer.threadRef as ThreadRef;
  // A big change: 90 files, whose numstat in one command would run far past the 2,000 characters a node sends back.
  const paths = Array.from({ length: 90 }, (_, i) => `src/screens/settings/part${String(i).padStart(2, "0")}.tsx`);
  k.ports.changesOf = { branch: "fleetd/T1-add-the-page", worktreePath: "/w/T1", paths };
  Object.assign(k.ports, { workSteps: async () => newestFirst(30) });
  const run = k.ports.runCommand;
  k.ports.runCommand = async (m, cwd, argv) => {
    await run(m, cwd, argv);
    if (argv[1] === "diff") {
      const out = argv.slice(argv.indexOf("--") + 1).map((p) => `12\t3\t${p}\n`).join("");
      // The node's own cut: only the last 2,000 characters come back.
      return { exitCode: 0, outputTail: out.slice(-2000) };
    }
    if (argv[1] === "log") return { exitCode: 0, outputTail: "a1b2c3d\tAdd the page\n" };
    return { exitCode: 0, outputTail: "" };
  };
  // What a page reading the task at its end sees: the record as the task.completed event goes out.
  let atEvent: Task | undefined;
  const offEvents = events(k.hub).subscribe((e) => {
    if (e.type === "task.completed" && (e.data as { taskId?: string } | undefined)?.taskId === writer.taskId) atEvent = k.t.get(writer.taskId);
  });
  k.threadRow(thread.threadId, "completed", "Done: the page is up.");
  k.thread("thread.completed", thread.threadId, { runId: "r1", endCause: "completed" });
  await until(() => atEvent !== undefined && KeptSteps.read(k.hub.db.conn, thread) !== undefined);
  offEvents();

  // Every file, none lost to the cut, and the files and commits already there when the end was said.
  const result = atEvent?.result;
  expect(result?.files).toHaveLength(90);
  expect(result?.files?.map((f) => f.path)).toEqual(paths);
  expect(result?.files?.[0]).toEqual({ path: "src/screens/settings/part00.tsx", additions: 12, deletions: 3 });
  expect(result?.commits).toEqual([{ sha: "a1b2c3d", subject: "Add the page" }]);
  expect(k.ports.commands.filter((c) => c.argv[1] === "diff").length).toBeGreaterThan(1);
  expect(k.ports.commands.find((c) => c.argv[1] === "diff")?.cwd).toBe("/w/T1");
  expect(KeptSteps.read(k.hub.db.conn, thread)?.length).toBe(30);

  // No node is linked in this kit: agent_work answers from the copy, a page at a time.
  const page = (await k.ok(key("read"), "agent_work", { ...thread, limit: 20 })) as { steps: WorkStep[]; before?: string; running: boolean };
  expect(page.running).toBe(false);
  expect(page.steps.map((s) => s.id)).toEqual(Array.from({ length: 20 }, (_, i) => step(i + 11).id));
  const rest = (await k.ok(key("read"), "agent_work", { ...thread, before: page.before })) as { steps: WorkStep[]; before?: string };
  expect(rest.steps.length).toBe(10);
  expect(rest.before).toBeUndefined();
  k.hub.shutdown.abort();
});

// A managed agent's commands from the hub go by the same rule as its own (shared/managed/placement.ts). One that the
// rule sends to the computer wakes it, at a price, only to read what the box has too.
test("no git command the hub sends at a writer's end or for its handoff wakes a managed agent's computer", async () => {
  const k = tasksKit();
  try {
    void k.t.run();
    const writer = await k.spawn("add the page", "write");
    const thread = writer.threadRef as ThreadRef;
    k.ports.changesOf = { branch: "fleetd/T1-add-the-page", worktreePath: "/w/T1", paths: ["package.json", "src/a page.tsx", "docs/it's.md", "app/[id]/(tabs)/$user.tsx"] };
    const run = k.ports.runCommand;
    k.ports.runCommand = async (m, cwd, argv) => {
      const out = await run(m, cwd, argv);
      // A ref that isn't there: the hub asks again from the start's commit.
      return argv.includes("--merge-base") ? { exitCode: 128, outputTail: "" } : out;
    };
    k.threadRow(thread.threadId, "completed", "Done: the page is up.");
    k.thread("thread.completed", thread.threadId, { runId: "r1", endCause: "completed" });
    await until(() => k.t.get(writer.taskId)?.state === "done");

    // It goes on elsewhere, from a handoff read where it was.
    k.ports.connected.add("lab-b");
    slots(k.hub).observeMachine("lab-b", "lab-b", { cpus: 16, load1: 0.5, memTotalBytes: 32 * GIB });
    store(k.hub).checkoutUpsert(P, "lab-b", "p1-b", "/home/runner/shop", "", Date.now());
    k.hub.db.conn
      .query("INSERT INTO leads (machine_id, project_id, thread_id, thread_machine, started_at, last_wake_at, session_generation) VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run(P.machineId, P.projectId, "lead-b", "lab-b", AT, AT);
    await k.t.message(k.lead, writer.taskId, "keep going on lab-b");
    await until(() => k.ports.launches.some((l) => l.machineId === "lab-b"));
    await k.t.startsRecorded();

    const sent = k.ports.commands.map((c) => c.argv);
    // Each kind was really sent, so none goes unlooked at.
    const kinds = new Set(sent.map((argv) => argv.slice(0, argv[1] === "diff" ? 5 : 3).join(" ").replace(/ [0-9a-f]{7,}$/, " <sha>")));
    expect([...kinds].sort()).toEqual([
      "git diff --numstat -M --merge-base", "git diff --numstat -M <sha>", "git log --format=%h%x09%<(72,trunc)%s", "git log --oneline", "git remote get-url", "git rev-list --count", "git status --short",
    ]);
    const box = new Set([...COMMAND_PROGRAMS, ...COMMAND_BUILTINS]);
    const line = (argv: string[]) => argv.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`)).join(" ");
    expect(sent.map(line).filter((command) => commandPlace(command, box, new Set(), false, "/home/fleetd/work/a1") !== "box")).toEqual([]);
  } finally {
    k.hub.shutdown.abort();
  }
});
