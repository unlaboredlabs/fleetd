// Historical OpenAI steps remain readable after migration. Replay saved ACP frames without a legacy runner.
// The previous runner titled each call in its own words
// ("Reading", "Searching", "fleetd agents"), which name no tool; the steps the app shows are named by the tool. The
// frames are fx 0.0.18's own (fixtures/acp/fx-0.0.18-tool-calls.jsonl), recorded on the devbox from the real fx
// driven by the session host against a stand-in Responses endpoint, with an MCP server named fleetd: its toolbox, an
// MCP call, a read, a grep, a glob, a fetch, a re-read of saved output, a shell command and a write, in one turn.
import { expect, test } from "bun:test";
import { actionLabel, activityLabel, type StepLabel } from "../../../app/desktop/src/shared/steps.ts";
import { activityOf } from "../../src/hub/executor/activity_tracker.ts";
import { toAction } from "../../src/hub/executor/thread_view.ts";
import { AcpDriver, type AcpOut } from "../../src/node/runner/host/acp.ts";
import type { ThreadItem } from "../../src/shared/sessions.ts";

const T0 = Date.parse("2026-12-11T23:40:00.000Z");
const at = (s: number) => ({ ms: T0 + s * 1000, at: new Date(T0 + s * 1000).toISOString() });

const label = (item: ThreadItem): StepLabel | undefined => {
  const a = toAction(item);
  return a === undefined ? undefined : actionLabel(a);
};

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
