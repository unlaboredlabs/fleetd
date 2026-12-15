import { expect, test } from "bun:test";
import { AcpDriver, identityText, type AcpSpec } from "../../src/node/runner/host/acp.ts";

test("refused agy boundary steer re-queues instructions and slash commands are never prepended", () => {
  const classify = () => ({ class: "other" as const, message: "refused", retries: 0 });
  const t = (ms: number) => ({ ms, at: new Date(ms).toISOString() });
  const v2 = "Updated Models guide.";
  const turnRule = "Do the work in the same turn; end a turn only when done, waiting on an armed wait, or asking.";
  const spec: AcpSpec = {
    agent: "antigravity",
    cwd: "/tmp",
    addDirs: [],
    mcpServers: [],
    systemPrompt: v2,
    model: "gemini-4-neon",
    effort: "high",
    approval: false,
    deny: [],
    allow: [],
    ask: [],
    stateFile: "/tmp/unused",
  };

  const saved: string[] = [];
  const d = new AcpDriver(spec, "agy-1", classify, () => {}, () => {}, "s1", "old-sha", (s) => saved.push(s));
  d.start();
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "1.5.28" } } }), t(100));
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { configOptions: [] } }), t(200));

  // Slash command is sent verbatim without prepending instructions.
  const slash = d.send("r0", "/compact", "plain", t(250));
  expect((slash.replies[0] as any).params.prompt[0].text).toBe("/compact");

  // Boundary steer consumes the pending note while r0 is active, then is refused -> note is re-queued.
  const steer = d.send("r1", "steer", "boundary", t(260));
  expect((steer.replies[0] as any).params.prompt[0].text).toContain("Updated system instructions");
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: -32000, message: "steer refused" } }), t(270));
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }), t(300));
  expect(saved).toEqual([]);

  // Next turn receives the re-queued instructions and records prompt-sha on completion.
  const r2 = d.send("r2", "after refused steer", "plain", t(400));
  expect((r2.replies[0] as any).params.prompt[0].text).toBe(
    `## Updated system instructions (supersede earlier ones)\n${v2}\n\n${identityText(spec)}\n\n${turnRule}\n\nafter refused steer`,
  );
  d.line(JSON.stringify({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } }), t(500));
  expect(saved.length).toBe(1);
});
