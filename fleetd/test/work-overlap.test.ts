import { expect, test } from "bun:test";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { work } from "../src/hub/work/index.ts";
import { overlapNote } from "../src/hub/work/overlap.ts";
import { changeDetail } from "../src/node/worktree/detail.ts";
import { P, tasksKit } from "./tasks-kit.ts";
import { AT, workstream } from "./work-kit.ts";

test("the writer sees another open order's observed edits, never a sibling, closed order or declared scope", async () => {
  const { hub, t: tasks, ports, spawn, lead } = tasksKit();
  const db = hub.db.conn;
  db.query("INSERT INTO project_env VALUES (?,?, 'SPEED_SPLIT_WORK','plain','1',NULL,1,?)").run(P.machineId, P.projectId, AT);
  work(hub).bindProject(P, { repoKey: "github.com/acme/shop", base: "main" });
  const writer = await spawn("Theme");
  expect(ports.launches[0]?.request.systemPrompt).toContain(`agents({taskId:"${writer.taskId}"})`);
  await spawn("Sibling");
  const other = workstream(hub, P, "New header");
  await spawn("Nav", "write", { workstreamId: other.workstreamId, paths: ["declared.ts"] });
  const caller = { ...lead, agent: { kind: "task" as const, taskId: writer.taskId } };
  const check = async () => (await leadCall(hub, tasks, caller, { op: "task_list", taskId: writer.taskId })).next;
  ports.changesOf = { paths: ["theme.ts"] };
  const note = await check();
  expect(note).toContain("pending: New header / Nav");
  expect(note).not.toContain("Sibling");
  expect(note).not.toContain("declared.ts");
  db.query("UPDATE project_env SET value='0'").run();
  expect(await check()).not.toContain("pending");
  db.query("UPDATE project_env SET value='1'").run();
  db.query("UPDATE workstreams SET data=json_set(data,'$.state','done') WHERE n=2").run();
  expect(await check()).toBe(`${writer.taskId} changes: theme.ts.`);
});

test("the fetched base, not stale landing paths, determines what still overlaps after a rebase", async () => {
  const git = async (args: string[]) => {
    if (args[0] === "rev-parse") return "b2345678\n";
    if (args[0] === "merge-base") return "a1234567\n";
    if (args[0] === "rev-list" && args.includes("a1234567..b2345678")) return "b2345678\nc3456789\n";
    if (args[0] === "ls-files") return "new file.ts\0";
    if (args.includes("--numstat")) return args.includes("b2345678") ? "3\t2\tfile.ts\x001\t1\telsewhere\0" : "1\t1\tfile.ts\0";
    return "diff --git a/file.ts b/file.ts\n+++ b/file.ts\n@@ -3 +3 @@ function feature()\n+  return 'private content';\n";
  };
  const ours = await changeDetail(git, "origin/main");
  const landed = [{ owner: "Release", sha: "b2345678", paths: ["file.ts", "elsewhere"] }];
  const stale = { owner: "Already rebased", sha: "a1234567", paths: ["file.ts"] };
  expect(overlapNote(ours, [], [stale])).toContain("owner unknown");
  expect(overlapNote(ours, [], [stale, { ...landed[0]!, sha: "c3456789" }])).toContain("Release @c345678");
  const note = overlapNote(ours, [{ owner: "Peer", changes: { paths: ["new file.ts", "peer.ts"] } }], landed);
  expect(note).toContain("landed (base @b234567): Release @b234567: file.ts +3/-2 (both: feature)");
  expect(note).toContain("pending: Peer: new file.ts");
  expect(note).not.toContain("elsewhere");
  expect(note).not.toContain("peer.ts");
  expect(JSON.stringify(ours)).not.toContain("private content");
  const rebased = await changeDetail(async (args) => args[0] === "merge-base" ? "b2345678" : git(args), "origin/main");
  expect(overlapNote(rebased, [{ owner: "Disjoint", changes: { paths: ["*.ts"] } }], landed)).toBeUndefined();
});
