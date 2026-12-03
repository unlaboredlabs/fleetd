// An agent's report with a block in it (a file it put in the chat with chat_file, as chat_file's answer tells it to):
// its result carries the report's parts as a lead message's do, the file's name, type and size filled in and the file
// kept as the project's, so the agent's page shows the card, not "Couldn't show this".
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { store as keep } from "../src/hub/intake/attachments.ts";
import { leadBy } from "../src/hub/lead_calls/index.ts";
import type { Task, TaskResult } from "../src/shared/contracts.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

test("an agent's report shows the file it put in the chat as a file card, filled in and kept as the project's", async () => {
  const k = tasksKit();
  void k.t.run();
  // The files go under a home of the test's own, not the working directory.
  const home = mkdtempSync(join(tmpdir(), "fleetd-report-"));
  homes.push(home);
  (k.hub.config as { home: string }).home = home;
  const reader = await k.spawn("make the invoice", "read");
  // chat_file stores an agent's file by its project's lead, as it does a lead's own.
  const own = (await keep(k.hub, { bytes: PDF }, "invoice.pdf", "application/pdf", leadBy(P))).attachmentId;
  const theirs = (await keep(k.hub, { bytes: PDF }, "other.pdf", "application/pdf", leadBy({ machineId: "lab-a", projectId: "p2" }))).attachmentId;
  const tail = [
    "Made the invoice.",
    "```fleetd-block",
    `{"v":1,"kind":"file","attachmentId":"${own}"}`,
    "```",
    "And another bot's file, which this one can't show:",
    "```fleetd-block",
    `{"v":1,"kind":"file","attachmentId":"${theirs}"}`,
    "```",
  ].join("\n");
  const thread = reader.threadRef?.threadId as string;
  k.threadRow(thread, "completed", tail);
  k.thread("thread.completed", thread, { runId: "r1", endCause: "completed" });
  await until(() => k.t.get(reader.taskId)?.state === "done");

  const result = (k.t.get(reader.taskId) as Task).result as TaskResult;
  const parts = result.parts ?? [];
  const blocks = parts.flatMap((p) => (p.block === undefined ? [] : [p.block]));
  expect(blocks).toEqual([{ v: 1, kind: "file", attachmentId: own, name: "invoice.pdf", mime: "application/pdf", bytes: PDF.length }]);
  // Each part is a slice of the tail; the other bot's block stays its fence.
  expect(parts.map((p) => result.tail.slice(p.start, p.end).trim().split("\n")[0])).toEqual([
    "Made the invoice.",
    "```fleetd-block",
    "And another bot's file, which this one can't show:",
    "```fleetd-block",
  ]);
  const project = (id: string) =>
    k.hub.db.conn.query<{ project: string | null }, [number]>("SELECT project FROM attachments WHERE n = ?").get(Number(id.slice(1)))?.project;
  expect(project(own)).toBe("lab-a/p1");
  expect(project(theirs)).toBeNull();
  k.hub.shutdown.abort();
});

test("a report with no block that shows carries no parts", async () => {
  const k = tasksKit();
  void k.t.run();
  const reader = await k.spawn("look around", "read");
  const thread = reader.threadRef?.threadId as string;
  k.threadRow(thread, "completed", "Looked.\n\nNothing to fix.\n\n```fleetd-block\n{\"v\":1,\"kind\":\"file\",\"attachmentId\":\"F999\"}\n```");
  k.thread("thread.completed", thread, { runId: "r1", endCause: "completed" });
  await until(() => k.t.get(reader.taskId)?.state === "done");
  expect((k.t.get(reader.taskId) as Task).result?.parts).toBeUndefined();
  k.hub.shutdown.abort();
});
