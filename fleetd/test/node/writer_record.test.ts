import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Masker } from "../../src/node/mask.ts";
import { startClaudeRelay } from "../../src/node/runner/host/claude_relay.ts";
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { startKeyRelay } from "../../src/node/runner/host/openai_relay.ts";
import type { Line } from "../../src/node/runner/host/protocol.ts";
import { revision, WriterRecord } from "../../src/node/runner/host/writer_record.ts";
import { writerRule } from "../../src/shared/lean_writer.ts";
import type { ItemKind } from "../../src/shared/sessions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "writer-"));
  dirs.push(dir);
  return dir;
}

const rules = `Keep the gate.\n${writerRule("trunk", "1")}`;
const goal = "Change lookup.\nDo not change public API.";
const stamp = { head: "head1", base: "base1", evidence: "clean", summary: "file.ts:10 lookup" };
const start = { RunStarted: { run_id: "wake" } };
const item = (kind: ItemKind) => ({ Item: { kind, id: "call", status: "completed" as const, title: "test", startedAt: "", updatedAt: "" } });

for (const api of ["messages", "input"] as const) {
  test(`${api} relay replaces old tools on cold wake, preserves instructions, review, live tool pairs and a stable prefix`, async () => {
    const dir = scratch();
    const logs = join(dir, "logs");
    const file = join(dir, "writer.json");
    const masker = new Masker([["PRIVATE", "redact-this-value"]]);
    const first = new WriterRecord(file, logs, async () => stamp, masker);
    const codex = api === "input";
    const user = (text: string) => ({ role: "user", content: [{ type: codex ? "input_text" : "text", text }] });
    const system = codex ? {} : { system: [{ type: "text", text: rules }] };
    const prefix = [...(codex ? [{ role: "developer", content: [{ type: "input_text", text: rules }] }] : []), user(goal)];
    const initial = { ...system, [api]: prefix };
    first.start(goal);
    first.observe(start);
    expect(await first.request(initial, api)).toBe(initial);
    const output = "a long log".repeat(4000) + "redact-this-value FAIL lookup";
    first.beforeTruncate("call", output);
    first.observe(item({ type: "command", command: "bun test", output: output.slice(0, 100), exitCode: 1 }));
    first.observe(item({ type: "tool", toolName: "mcp__fleetd__review_read", input: {}, output: JSON.stringify({ prs: [{ open: [{ id: "one", claim: "fix lookup" }] }] }) }));
    first.observe({ RunEnded: { run_id: "old", outcome: "Interrupted", usage: null } });
    const disk = readFileSync(file, "utf8");
    expect(disk).not.toContain("redact-this-value");
    expect(disk.length).toBeLessThan(2000);
    const originals = readdirSync(logs).map(name => readFileSync(join(logs, name), "utf8")).join("");
    expect(originals).toContain("a long log".repeat(4000));
    expect(originals).not.toContain("redact-this-value");
    const record = new WriterRecord(file, logs, async () => ({ ...stamp, base: "base2" }), masker);
    record.observe(start);
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { return Response.json(await req.json()); } });
    const relay = codex ? startKeyRelay(upstream.url.href, "dummy", masker, undefined, undefined, record) : startClaudeRelay(upstream.url.href, masker, undefined, record);
    const post = async (rows: unknown[]) => {
      const body = JSON.stringify({ ...system, [api]: rows });
      const res = await fetch(relay.url + (codex ? "/responses" : "/v1/messages"), { method: "POST", body });
      return (await res.json() as Record<string, unknown[]>)[api]!;
    };
    const pair = (text: string) => codex ? [
      { type: "function_call", call_id: text, name: "shell", arguments: "{}" }, { type: "function_call_output", call_id: text, output: text },
    ] : [
      { role: "assistant", content: [{ type: "tool_use", id: text, name: "Bash" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: text, content: text }] },
    ];
    try {
      const steer = user("Do not edit docs");
      const wake = user("CI failed on main; new blocker: missing callers");
      const history = [...prefix, ...pair("old"), steer, { role: "assistant", content: "previous reply" }, wake];
      const sent = await post(history);
      expect(sent.slice(0, -2)).toEqual([...prefix, steer]);
      expect(sent.at(-1)).toEqual(wake);
      const note = JSON.stringify(sent.at(-2));
      for (const part of ["base was base1", "Base base2", "file.ts:10 lookup", "one: fix lookup", "exit=1", "***PRIVATE*** FAIL lookup"]) expect(note).toContain(part);
      record.observe(item({ type: "command", command: "new work", output: "progress" }));
      expect(await post([...history, ...pair("current")])).toEqual([...sent, ...pair("current")]);
      record.observe(item({ type: "compaction", trigger: "auto" }));
      const compact = await post([...(codex ? prefix.slice(0, 1) : []), user("native summary")]);
      expect(JSON.stringify(compact)).toContain("Do not change public API.");
      expect(JSON.stringify(compact)).toContain("native summary");
    } finally {
      relay.stop();
      upstream.stop(true);
    }
  });
}

test("an unavailable checkout or unrelated helper request leaves the native conversation alone", async () => {
  const dir = scratch();
  const record = new WriterRecord(join(dir, "state"), dir, async () => { throw new Error("no checkout"); });
  const helper = { messages: [{ role: "user", content: "summarize" }] };
  expect(await record.request(helper, "messages")).toBe(helper);
  const body = { ...helper, system: rules };
  expect(await record.request(body, "messages")).toBe(body);
  const missing = new WriterRecord(join(dir, "missing"), dir, async () => stamp);
  missing.resume();
  missing.start("Not a replacement goal");
  expect(await missing.request(body, "messages")).toBe(body);
});

test("Claude's native Monitor wake gets a fresh checkpoint before the mapper sees the first reply", async () => {
  const dir = scratch();
  let revision = 0;
  const record = new WriterRecord(join(dir, "state"), dir, async () => ({ ...stamp, head: `head${++revision}` }));
  const mapper = new StreamMapper("local", () => undefined);
  const now = { at: new Date(0).toISOString(), ms: 0 };
  const feed = (line: Line) => {
    for (const event of mapper.feed(line, now).events) record.observe(event);
  };
  const brief = { role: "user", content: goal };
  record.start(goal);
  mapper.send("first", goal, "plain", now);
  feed({ type: "command_lifecycle", command_uuid: "first", state: "started" });
  await record.request({ system: rules, messages: [brief] }, "messages");
  mapper.send("queued", "cancel me", "plain", now);
  mapper.withdraw("queued");
  feed({ type: "command_lifecycle", command_uuid: "queued", state: "cancelled" });
  mapper.send("joined", "also check the result", "plain", now);
  feed({ type: "command_lifecycle", command_uuid: "joined", state: "started" });
  const active = { system: rules, messages: [
    brief,
    { role: "assistant", content: [{ type: "tool_use", name: "Monitor", id: "mon" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "mon", content: "old log" }] },
  ] };
  expect(await record.request(active, "messages")).toBe(active);
  feed({ type: "result", subtype: "success", result: "Armed", is_error: false, user_message_uuid: "first" });
  feed({ type: "system", subtype: "task_notification", status: "completed", tool_use_id: "mon" });
  const wake = { system: rules, messages: [...active.messages, { role: "assistant", content: "Armed" }, { role: "user", content: "Job done" }] };
  const first = await record.request(wake, "messages");
  expect(JSON.stringify(first)).toContain("HEAD head2");
  expect(JSON.stringify(first)).not.toContain("old log");
  feed({ type: "assistant", message: { id: "second", content: [{ type: "text", text: "Checking" }] } });
  expect(await record.request(wake, "messages")).toEqual(first);
});

test("an explicit send after a background notice on Claude resume gets its own checkpoint", async () => {
  const dir = scratch();
  let head = "before";
  const open = () => new WriterRecord(join(dir, "state"), dir, async () => ({ ...stamp, head }));
  open().start(goal);
  const record = open();
  record.resume();
  const mapper = new StreamMapper("local", () => undefined, undefined, undefined, undefined, true);
  const now = { at: new Date(0).toISOString(), ms: 0 };
  const feed = (line: Line) => {
    for (const event of mapper.feed(line, now).events) record.observe(event);
  };
  mapper.send("waiting", "review", "plain", now);
  const messages = [{ role: "user", content: goal }, { role: "assistant", content: "Armed" }, { role: "user", content: "Job done" }];
  expect(JSON.stringify(await record.request({ system: rules, messages }, "messages"))).toContain("HEAD before");
  feed({ type: "assistant", message: { id: "notice", content: [{ type: "text", text: "Committed" }] } });
  feed({ type: "result", origin: "task-notification", subtype: "success", result: "Committed", is_error: false });
  head = "after";
  feed({ type: "command_lifecycle", command_uuid: "waiting", state: "started" });
  const sent = await record.request({ system: rules, messages: [
    ...messages,
    { role: "assistant", content: [{ type: "tool_use", id: "commit" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "commit", content: "notice log" }] },
    { role: "assistant", content: "Committed" }, { role: "user", content: "review" },
  ] }, "messages");
  expect(JSON.stringify(sent)).toContain("HEAD after");
  expect(JSON.stringify(sent)).not.toContain("notice log");
});

test("a warm monitor wake keeps the exact brief and a steer joined to an older tool result", async () => {
  const dir = scratch();
  const record = new WriterRecord(join(dir, "state"), dir, async () => stamp);
  const brief = { role: "user", content: goal };
  const body = { system: rules, messages: [brief] };
  record.start(goal);
  record.observe(start);
  await record.request(body, "messages");
  record.observe({ AssistantText: { message_id: "m", text: "Waiting for the check" } });
  record.observe({ RunEnded: { run_id: "first", outcome: { Completed: { text: "Waiting" } }, usage: null } });
  record.observe(start);
  const steer = { type: "text", text: "Use the revised constraint" };
  const wake = { role: "user", content: "Monitor: done exit=1" };
  const messages = [brief, { role: "assistant", content: "prior work" }, { role: "user", content: [{ type: "tool_result", content: "long log" }, steer] }, wake];
  const next = await record.request({ ...body, messages }, "messages");
  expect(next.messages.slice(0, 2)).toEqual([brief, { role: "user", content: [steer] }]);
  expect(next.messages.at(-1)).toEqual(wake);
  expect(JSON.stringify(next)).toContain("Waiting for the check");
  expect(JSON.stringify(next)).not.toContain("long log");
  record.observe(start);
  const joined = await record.request({ ...body, messages: messages.slice(0, -1) }, "messages");
  expect(joined.messages.at(-1)).toEqual({ role: "user", content: [steer] });
  expect(JSON.stringify(joined)).not.toContain("long log");
  expect(JSON.stringify(joined)).not.toContain("prior work");
});

test("a changed base and same-sized dirty edit invalidate evidence independently; untracked files force a reread", async () => {
  const dir = scratch();
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=devbox", "-c", "user.email=devbox@example.test", ...args], { cwd: dir });
    if (run.exitCode) throw new Error(run.stderr.toString());
  };
  git("init", "-q");
  const path = join(dir, "file.ts");
  writeFileSync(path, "function lookup() {\nreturn 1;\n}\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  git("commit", "--allow-empty", "-qm", "next");
  writeFileSync(path, "function lookup() {\nreturn 2;\n}\n");
  const before = await revision(dir, "trunk");
  expect(before.summary).toContain("file.ts:2 function lookup");
  writeFileSync(path, "function lookup() {\nreturn 3;\n}\n");
  git("update-ref", "refs/remotes/origin/trunk", "HEAD");
  const after = await revision(dir, "trunk");
  expect(after.head).toBe(before.head);
  expect(after.evidence).not.toBe(before.evidence);
  expect(after.base).not.toBe(before.base);
  writeFileSync(join(dir, "new.ts"), "new file");
  expect((await revision(dir, "trunk")).evidence).toBe("incomplete");
});
