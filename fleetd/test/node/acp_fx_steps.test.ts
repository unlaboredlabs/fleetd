// Historical OpenAI steps remain readable after migration. Replay saved ACP frames without a legacy runner.
// The previous runner titled each call in its own words
// ("Reading", "Searching", "fleetd agents"), which name no tool; the steps the app shows are named by the tool. The
// frames are fx 0.0.18's own (fixtures/acp/fx-0.0.18-tool-calls.jsonl), recorded on the devbox from the real fx
// driven by the session host against a stand-in Responses endpoint, with an MCP server named fleetd: its toolbox, an
// MCP call, a read, a grep, a glob, a fetch, a re-read of saved output, a shell command and a write, in one turn.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { actionLabel, activityLabel, mergeSteps, type StepLabel } from "../../../app/desktop/src/shared/steps.ts";
import { activityOf } from "../../src/hub/executor/activity_tracker.ts";
import { toAction } from "../../src/hub/executor/thread_view.ts";
import { AcpDriver, type AcpOut } from "../../src/node/runner/host/acp.ts";
import type { RunnerEvent } from "../../src/node/runner/host/events.ts";
import type { ThreadItem } from "../../src/shared/sessions.ts";

const T0 = Date.parse("2026-12-11T23:40:00.000Z");
const at = (s: number) => ({ ms: T0 + s * 1000, at: new Date(T0 + s * 1000).toISOString() });
const FRAMES = readFileSync(join(import.meta.dir, "../fixtures/acp/fx-0.0.18-tool-calls.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.trim() !== "")
  .map((l) => JSON.parse(l) as Record<string, unknown>);

/** The items fleetd keeps of the recorded turn, each as the node last holds it (its final state, by id). */
function itemsOfTurn(): { seen: ThreadItem[]; kept: ThreadItem[] } {
  const driver = new AcpDriver({ cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null" }, undefined, () => undefined);
  const events: RunnerEvent[] = [];
  const take = (out: AcpOut | undefined) => {
    for (const r of (out?.replies ?? []) as { id?: number; method?: string }[]) {
      if (r.method && r.method !== "session/prompt" && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
    }
    events.push(...(out?.events ?? []));
  };
  take(driver.start());
  take(driver.send("r1", "check the agents", "plain", at(0)));
  FRAMES.forEach((update, i) => take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } }), at(1 + i))));
  const seen = events.flatMap((e) => (typeof e === "object" && e !== null && "Item" in e ? [e.Item as ThreadItem] : []));
  const last = new Map(seen.map((i) => [i.id, i]));
  return { seen, kept: [...last.values()] };
}

const label = (item: ThreadItem): StepLabel | undefined => {
  const a = toAction(item);
  return a === undefined ? undefined : actionLabel(a);
};

test("fx's recorded calls read as what each did, live and once done, with no placeholder among them", () => {
  const { seen, kept } = itemsOfTurn();
  expect(kept.map((i) => i.id)).toEqual(["call_1", "call_2", "call_3", "call_4", "call_5", "call_6", "call_7", "call_8", "call_9", "call_10"]);
  // Once done: the toolbox and the re-read of saved output touch nothing, as Claude's ToolSearch, unless it failed (the
  // re-read with no handle); the rest say what.
  expect(kept.map((i) => label(i)?.text ?? null)).toEqual([
    null,
    null,
    "Checked on the agents",
    "Read `notes.md`",
    "Searched the code",
    "Searched the code",
    "Read `127.0.0.1:9`",
    "Read saved output",
    "Ran the tests",
    "Edited `notes.md`",
  ]);
  // Failures stay failures: the missing file, the refused fetch, the re-read with no handle, the tests that matched no
  // file (exit 1).
  expect(kept.filter((i) => label(i)?.failed !== undefined).map((i) => i.id)).toEqual(["call_4", "call_7", "call_8", "call_9"]);
  // While each runs: its words in the present, never "Working".
  const live = seen.filter((i) => i.status === "running").map((i) => label(i)?.text ?? null);
  expect(live).not.toContain("Working");
  expect(live).toContain("Checking on the agents");
  expect(live).toContain("Running the tests");
  expect(kept.map((i) => label(i)?.text)).not.toContain("Worked");
});

test("a search carries what it looked for, and a fetch its page", () => {
  const { kept } = itemsOfTurn();
  const byId = new Map(kept.map((i) => [i.id, toAction(i)]));
  expect(byId.get("call_3")?.summary).toBe("mcp__fleetd__agents");
  expect(byId.get("call_5")).toMatchObject({ summary: "grep_files", target: "prompt_cache_key" });
  expect(byId.get("call_6")).toMatchObject({ summary: "glob_files", target: "src/**/*.ts" });
  expect(byId.get("call_7")).toMatchObject({ summary: "web_fetch", target: "http://127.0.0.1:9/status" });
});

test("a credential in what a search looked for or the page a fetch read shows as [secret], live and once done", () => {
  const driver = new AcpDriver({ cwd: "/w", addDirs: [], mcpServers: [], model: "", effort: "", approval: false, deny: [], allow: [], ask: [], stateFile: "/dev/null" }, undefined, () => undefined);
  const items: ThreadItem[] = [];
  const take = (out: AcpOut | undefined) => {
    for (const r of (out?.replies ?? []) as { id?: number; method?: string }[]) {
      if (r.method && r.method !== "session/prompt" && r.id !== undefined) take(driver.line(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: r.method === "session/new" ? { sessionId: "s1" } : {} }), at(0)));
    }
    for (const e of out?.events ?? []) if (typeof e === "object" && e !== null && "Item" in e) items.push(e.Item as ThreadItem);
  };
  take(driver.start());
  take(driver.send("r1", "look", "plain", at(0)));
  const key = `sk-${"0".repeat(24)}`;
  const calls: [string, string, string, Record<string, string>][] = [
    ["a", "search", "grep_files", { pattern: key }],
    ["b", "fetch", "web_fetch", { url: "https://example.com/?token=demo12345" }],
    ["c", "fetch", "web_fetch", { url: "https://user:hunter@example.com/page?token=demoonlyalphabetictoken#access_token=abc" }],
  ];
  for (const [toolCallId, kind, name, rawInput] of calls) {
    for (const update of [{ sessionUpdate: "tool_call", toolCallId, name, kind, rawInput, status: "pending" }, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" }]) {
      take(driver.line(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } }), at(1)));
    }
  }
  // What the activity line, the steps and their history show; the call's own input stays as the tool took it.
  const shown = JSON.stringify(items.map((i) => [i.kind.type === "tool" ? i.kind.class : undefined, toAction(i), label(i), activityLabel(activityOf(i.kind, undefined)!)]));
  expect(shown).not.toContain(key);
  // A URL's query, fragment and sign-in can carry a token in any shape: the page shows without them.
  for (const t of ["demo12345", "demoonlyalphabetictoken", "hunter", "access_token"]) expect(shown).not.toContain(t);
  expect(items.map((i) => toAction(i)?.target)).toEqual(["[secret]", "[secret]", "https://example.com/", "https://example.com/", "https://example.com/page", "https://example.com/page"]);
});

test("steps an older hub kept under fx's titles read as their tools too, and a run of them doesn't pile up", () => {
  const { kept } = itemsOfTurn();
  // What toAction gave a tool call before: the call's title in the tool's place.
  const old = kept.flatMap((i) => {
    const a = toAction(i);
    return a === undefined ? [] : [a.kind === "tool_call" ? { ...a, summary: i.title } : a];
  });
  expect(old.map((a) => a.summary)).toContain("Searching toolbox");
  expect(old.map((a) => a.summary)).toContain("fleetd agents");
  const labels = old.map((a) => actionLabel(a)?.text ?? null);
  expect(labels).toEqual([null, null, "Checked on the agents", "Read `notes.md`", "Searched the code", "Searched the code", "Read `127.0.0.1:9`", "Read saved output", "Ran the tests", "Edited `notes.md`"]);
  // Two fleetd calls of one kind in a row still read as two steps once merged: nothing real is folded away.
  const twice = mergeSteps([actionLabel({ ...old[2]!, summary: "fleetd agents" })!, actionLabel({ ...old[2]!, summary: "fleetd brief_read" })!]);
  expect(twice.map((l) => l.text)).toEqual(["Checked on the agents", "Read the brief"]);
});

test("Claude's steps read as before: its title is its tool's name, and its thoughts keep their words", () => {
  const claude = (toolName: string, title: string, cls?: ThreadItem["kind"] extends infer K ? (K extends { type: "tool"; class?: infer C } ? C : never) : never): ThreadItem => ({
    id: "t1",
    status: "completed",
    title,
    startedAt: at(0).at,
    completedAt: at(1).at,
    updatedAt: at(1).at,
    kind: { type: "tool", toolName, input: {}, outputOmitted: false, ...(cls ? { class: cls } : {}) },
  });
  expect(toAction(claude("mcp__fleetd__agents", "mcp__fleetd__agents", { type: "mcp", server: "fleetd", tool: "agents" }))?.summary).toBe("mcp__fleetd__agents");
  expect(label(claude("Read", "Read", { type: "read", path: "src/a.ts" }))?.text).toBe("Read `a.ts`");
  expect(label(claude("Thinking", "Thinking: The cache key moves on resume.", undefined))).toMatchObject({ text: "The cache key moves on resume.", prose: true });
});
