// A lead of a bot whose "Ask me before it acts" asks, on its own computer (D2066): its claude is told to ask for every
// tool of its connections, above whatever a settings file in its folder allows; the node answers the calls that never
// ask where they are asked for, and only the rest goes to the hub. Over the stand-in session host (fake-host.ts), which
// asks as claude does: one PermissionRequest for a tool and its input.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import * as claude from "../../src/node/runner/claude.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { NodeFrame } from "../../src/node/wire.ts";
import type { AskingServer } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
const frames: NodeFrame[] = [];
let service: SessionService;
const { ok } = hubCalls(() => service);
setDefaultTimeout(30_000);
const summary = (id: string) => service.store.session(id)?.summary;

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start(sessionConfig(home.dir));
  service.attach((f) => frames.push(f));
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
  await ok("subscribe", { caughtUp: true });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

// As the hub names them at launch (integrations/policy.ts `leadAsking`): a custom connection, Google's own, and one
// with its reads marked.
const ASKING: AskingServer[] = [{ name: "crm" }, { name: "google", provider: "composio" }, { name: "wiki", integration: { readTools: ["list_pages"] } }];
const LEAD = { projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, role: "lead" };
const settingsText = (id: string) => fs.readFile(join(home.dir, "node", "sessions", id, "settings.json"), "utf8");
/** What the hub was told of prompts of `id`: every frame the node sent that carries one waiting for an answer. */
const told = (id: string) => frames.filter((f) => JSON.stringify(f).includes(`"pendingPermission"`) && JSON.stringify(f).includes(`"${id}"`)).length;

let runs = 0;
/** One call of the lead's claude: whether it ran with nothing sent to the hub, or what the hub was asked. */
async function calls(id: string, tool: string, input: unknown, first = false, more: Record<string, unknown> = {}) {
  const runId = `r${++runs}`;
  const text = `tool:${tool} ${JSON.stringify(input)}`;
  const before = told(id);
  if (first) await ok("launch", { ...LEAD, ...more, sessionId: id, runId, prompt: text });
  else await ok("send", { sessionId: id, runId, text });
  await until(`the call of ${tool} to run or wait`, () => {
    const s = summary(id);
    return s?.latestRun?.id === runId && (s.latestRun.status === "completed" || s.pendingPermission !== undefined);
  });
  const pending = summary(id)?.pendingPermission;
  if (!pending) return { ran: summary(id)?.latestAssistantTail, hub: told(id) - before, by: service.store.item(id, `perm-req-${runId}`)?.kind };
  const asked = { toolName: pending.toolName, input: pending.input };
  // It is told once the prompt is stored.
  await until("the hub to be told of the prompt", () => told(id) > before);
  // The hub's answer, as a person's no reaches the node.
  await ok("answer", { sessionId: id, requestId: pending.requestId, decision: { behavior: "deny", message: "no" } });
  await until("the refused call to end", () => summary(id)?.latestRun?.id === runId && summary(id)?.latestRun?.status === "completed");
  return { asked, ran: summary(id)?.latestAssistantTail };
}

test("a Claude lead of a bot that asks starts with an ask rule for every connection it has, and one on Never with exactly what it had", async () => {
  await calls("devbox-asks", "mcp__crm__list_contacts", {}, true, { asking: ASKING });
  await calls("devbox-never", "mcp__crm__list_contacts", {}, true);
  const [asks, never] = [await settingsText("devbox-asks"), await settingsText("devbox-never")];
  const own = claude.roleAsk("lead", "approval-required");
  // One rule a connection, each for every tool of it, after the lead's own: claude ranks an ask rule above every rule
  // that allows, a settings file's in the lead's folder included.
  expect(JSON.parse(asks).permissions.ask).toEqual([...own, "mcp__crm", "mcp__google", "mcp__wiki"]);
  expect(JSON.parse(never).permissions.ask).toEqual(own);
  // fleetd's own tools a lead is always asked for are among them in every setting: an allow rule in such a file for
  // `mcp__fleetd`, or for one of them, can't take it past its card either.
  expect(own).toEqual(expect.arrayContaining(["mcp__fleetd__confirm_step", "mcp__fleetd__automation_confirm", "mcp__fleetd__project_propose"]));
  // Nothing else of the settings differs: the lead on Never is told byte for byte what it was told before.
  const without = JSON.parse(asks.replaceAll("devbox-asks", "devbox-never"));
  without.permissions.ask = own;
  expect(JSON.stringify(without)).toBe(JSON.stringify(JSON.parse(never)));
  expect(never).not.toContain("mcp__crm");
  // Only a lead in the mode that asks gets such rules: an agent, or a lead that runs everything, gets none.
  expect(claude.roleAsking("lead", "approval-required", ASKING)).toEqual(ASKING);
  expect(claude.roleAsking("assistant", "approval-required", ASKING)).toEqual(ASKING);
  expect(claude.roleAsking("worker", "approval-required", ASKING)).toEqual([]);
  expect(claude.roleAsking("lead", "full-access", ASKING)).toEqual([]);
  expect(claude.roleAsking("lead", "approval-required", undefined)).toEqual([]);
});

test("a read or a plain write through a connection is answered on the lead's own computer with no call to the hub, and a send, share or delete always goes to it", async () => {
  const id = "devbox-asking";
  // Reads and plain writes of each kind of connection, and a gateway's call of a read: run at once, the hub told of
  // no prompt at all.
  const unasked: [string, unknown][] = [
    ["mcp__crm__list_contacts", { q: "ada" }],
    ["mcp__crm__update_contact", { id: "c-1", note: "see https://example.com/a" }],
    ["mcp__crm__call_tool", { name: "list_emails", arguments: {} }],
    ["mcp__wiki__list_pages", {}],
    ["mcp__wiki__get_page", { id: "p-1" }],
    ["mcp__google__gmail_search", { query: "from:ada" }],
    ["mcp__google__gmail_draft", { to: ["ada@example.com"], body: "hi" }],
  ];
  for (const [i, [tool, input]] of unasked.entries()) {
    const got = await calls(id, tool, input, i === 0, { asking: ASKING });
    expect([tool, got.ran, got.hub, got.asked]).toEqual([tool, `ok: ran ${tool}`, 0, undefined]);
    expect([tool, got.by]).toEqual([tool, { type: "permission", requestId: expect.any(String), toolName: tool, summary: tool, decision: { behavior: "allow" } }]);
  }
  expect(told(id)).toBe(0);
  // What asks goes to the hub as every prompt did, with its input, and doesn't run until the hub says so: a send,
  // share, delete or spend, a gateway's call of one, Google's send, a named connection's write.
  const asked: [string, unknown][] = [
    ["mcp__crm__send_message", { to: "ada@example.com", body: "hi" }],
    ["mcp__crm__share_document", { id: "d-1" }],
    ["mcp__crm__delete_contact", { id: "c-1" }],
    ["mcp__crm__create_payment", { amount: 20 }],
    ["mcp__crm__call_tool", { name: "send_email", arguments: { to: "ada@example.com" } }],
    ["mcp__google__gmail_send", { to: ["ada@example.com"], subject: "hi", body: "hi" }],
    ["mcp__wiki__update_page", { id: "p-1", text: "hi" }],
    // A named connection's read that carries a link asks at the hub, so it goes there.
    ["mcp__wiki__get_page", { note: "see https://example.com/a" }],
  ];
  for (const [tool, input] of asked) {
    const got = await calls(id, tool, input);
    expect([tool, got.asked, got.ran]).toEqual([tool, { toolName: tool, input }, `ok: didn't run ${tool}`]);
  }
  // What the node can't tell it never answers: a connection it wasn't told of (the machine's own, one added since the
  // lead started), a tool that is no connection's, and a call whose input is larger than a prompt carries.
  for (const [tool, input] of [["mcp__other__list_things", {}], ["mcp__crmx__list_contacts", {}], ["WebFetch", { url: "https://example.com" }]] as [string, unknown][]) {
    const got = await calls(id, tool, input);
    expect([tool, got.asked?.toolName, got.ran]).toEqual([tool, tool, `ok: didn't run ${tool}`]);
  }
  const large = await calls(id, "mcp__crm__list_contacts", { q: "x".repeat(70_000) });
  expect([large.asked?.toolName, large.asked?.input, large.ran]).toEqual(["mcp__crm__list_contacts", undefined, "ok: didn't run mcp__crm__list_contacts"]);
  await ok("stop", { sessionId: id });
});

test("a lead on Never, or one started by a hub that names no connection, sends every prompt to the hub as before", async () => {
  // Its claude asks for none of these on Never (the connection is allowed whole); a prompt that comes anyway is the
  // hub's, which answers it at once there.
  for (const [tool, input] of [["mcp__crm__list_contacts", {}], ["mcp__crm__send_message", { to: "ada@example.com" }]] as [string, unknown][]) {
    const got = await calls("devbox-never", tool, input);
    expect([tool, got.asked, got.ran]).toEqual([tool, { toolName: tool, input }, `ok: didn't run ${tool}`]);
  }
  await ok("stop", { sessionId: "devbox-never" });
  await ok("stop", { sessionId: "devbox-asks" });
});
