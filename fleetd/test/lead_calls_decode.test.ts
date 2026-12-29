import { afterAll, expect, test } from "bun:test";
import mcpToolsText from "../../app/desktop/src/shared/contracts/schema/McpTools.json" with { type: "text" };
import { LEAD_CALL_DEFS } from "../src/hub/api/decode.ts";
import { LEAD_CALLS } from "../src/shared/wire_tags.ts";
import { leadCalls, type LeadCall, type LeadResultFrame } from "../src/hub/lead_calls/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { hubHome } from "./helpers.ts";
import { contractSchema } from "../src/shared/contract_schema.ts";

const home = hubHome();
const { hub } = build(home.dir, { host: "127.0.0.1", port: 0 });
afterAll(() => {
  hub.db.close();
  home.done();
});

hub.db.conn
  .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES ('devbox', 'p1', '', '2026-11-08T10:00:00Z', ?)")
  .run(JSON.stringify({ projectId: "p1", workspaceRoot: "/work/app", machineId: "devbox" }));

const calls = leadCalls(hub);
const seen: LeadCall[] = [];
for (const op of LEAD_CALLS) {
  calls.register(op, (_caller, call) => {
    seen.push(call);
    return {};
  });
}
const answer = (call: unknown, cwd = "/work/app") => calls.answer("devbox", { id: "c1", cwd, call: call as LeadCall });
const refusal = (frame: LeadResultFrame) => ("error" in frame ? frame.error : undefined);

test("every lead call op has its contract in LeadCall.json, and the defs it shares with McpTools.json are the same", () => {
  const variants = (LEAD_CALL_DEFS.LeadCall?.oneOf ?? []).map((v) => (v.properties?.op as { const?: string }).const);
  expect(new Set(variants)).toEqual(new Set(LEAD_CALLS));
  const mcp = contractSchema(mcpToolsText).$defs;
  for (const [name, def] of Object.entries(LEAD_CALL_DEFS)) {
    if (name in mcp) expect([name, mcp[name]]).toEqual([name, def]);
  }
});

test("types, required fields, unknown ops and a bad frame are refused in serde's words", async () => {
  const detail = async (call: unknown, cwd?: string) => refusal(await answer(call, cwd))?.message.replace("Invalid lead call: ", "");
  expect(await detail({ op: "nope" })).toStartWith("unknown variant `nope`, expected one of");
  expect(await detail({ key: "a.b" })).toBe("missing field `op`");
  expect(await detail("decide")).toBe('invalid type: string "decide", expected internally tagged enum LeadCall');
  expect(await detail({ op: "decide", key: "a.b" })).toBe("missing field `value`");
  expect(await detail({ op: "decide", key: "Not A Key", value: "v" })).toStartWith("expected a string matching");
  expect(await detail({ op: "task_spawn", workstreamId: 1, title: "t", prompt: "p" })).toBe(
    "invalid type: integer `1`, expected a string",
  );
  expect(await detail({ op: "ask_lead", question: "" })).toBe("expected a non-empty string");
  expect(await detail({ op: "ask_lead", question: "x".repeat(4001) })).toBe("question has 4001 characters, maximum 4000");
  expect(await detail({ op: "ask_lead", question: "?" }, "work/app")).toBe("cwd must be an absolute path");
  // agent_message names agents by id, or the bot for a note to all of them.
  // (It decodes; only the policy refuses it here, from no task.)
  expect(await detail({ op: "agent_message", to: ["bot"], text: "moving the pin" })).toStartWith("agent_message is one agent's message");
  expect(await detail({ op: "agent_message", to: ["all"], text: "x" })).toStartWith("expected a string matching");
});

