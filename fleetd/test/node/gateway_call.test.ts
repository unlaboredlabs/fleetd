// A call through fleetd's gateway (`servers`' `call` tool) is unwrapped once, the same way by the session hosts that
// ask leave for it (Antigravity's and Codex's) and by the gateway that runs it: what is asked, shown and approved is
// the server's own tool with its own arguments. One that can't be unwrapped is refused where it is read, and never
// asked about or allowed as the gateway's own tool.
import { expect, test } from "bun:test";
import { GATEWAY_UNREAD, gatewayCall } from "../../src/node/runner/antigravity_spec.ts";
import { GATEWAY_LEADS, gatewayLead, gatewayRuns } from "../gateway-lead-kit.ts";

const MAIL = { to: ["bo@example.com"], subject: "Hi", body: "Lunch?" };

test("a gateway call reads as the server, its tool and the arguments passed on, or not at all", () => {
  expect(gatewayCall({ server: "google", tool: "gmail_send", arguments: MAIL, toolSummary: "Send the mail" })).toEqual({ server: "google", tool: "gmail_send", args: MAIL });
  // No arguments is a call with none, as the gateway runs it.
  for (const none of [{}, { arguments: undefined }, { arguments: null }]) expect(gatewayCall({ server: "crm", tool: "list", ...none })).toEqual({ server: "crm", tool: "list", args: {} });
  for (const unread of [
    undefined,
    null,
    "google gmail_send",
    [],
    {},
    { tool: "gmail_send", arguments: MAIL },
    { server: "google", arguments: MAIL },
    { server: "", tool: "gmail_send" },
    { server: "google", tool: "" },
    { server: 1, tool: "gmail_send" },
    { server: "google", tool: ["gmail_send"] },
    { server: "google", tool: "gmail_send", arguments: JSON.stringify(MAIL) },
    { server: "google", tool: "gmail_send", arguments: [MAIL] },
    { server: "google", tool: "gmail_send", arguments: 3 },
  ]) {
    expect([unread, gatewayCall(unread)]).toEqual([unread, undefined]);
  }
});

for (const model of GATEWAY_LEADS) {
  test(`a lead on ${model}: the hub is asked about the connection's tool and its own arguments, which are what the gateway runs on a yes`, async () => {
    const lead = gatewayLead(model);
    const wrapped = lead.wraps("google", "gmail_send", MAIL);
    const call = lead.calls(wrapped);
    expect(call).toEqual({ id: call.id, asked: { requestId: expect.any(String), toolName: "mcp__google__gmail_send", input: MAIL, summary: expect.any(String) } });
    expect(lead.answer(call, true)).toBe("allow");
    expect(await gatewayRuns(wrapped)).toEqual({ ran: { server: "google", tool: "gmail_send", arguments: MAIL } });
    expect(lead.ends(call, wrapped, "sent")).toEqual({ status: "completed", toolName: "mcp__google__gmail_send", input: MAIL, output: "sent" });
    // A no is a no to the harness.
    const again = lead.calls(wrapped);
    expect(lead.answer(again, false)).toBe("deny");
  });

  test(`a lead on ${model}: a gateway call that doesn't say what it runs is refused with why, never asked about or allowed as the gateway's own`, async () => {
    const lead = gatewayLead(model);
    for (const wrapped of [
      // What it would run is text, not the object the gateway passes on.
      { server: "google", tool: "gmail_send", arguments: JSON.stringify(MAIL) },
      { server: "google", tool: "gmail_send", arguments: [MAIL] },
      // No server, or no tool: nothing says whose rules it falls under.
      { tool: "gmail_send", arguments: MAIL },
      { server: "google", arguments: MAIL },
      { server: { name: "google" }, tool: "gmail_send", arguments: MAIL },
      {},
    ]) {
      const call = lead.calls(wrapped);
      // Its host refuses it by itself: the hub is never asked, so no card, check or rule can pass it by its outside.
      expect([wrapped, call]).toEqual([wrapped, { id: call.id, answered: "deny" }]);
      // The thread says why, on the call.
      expect([wrapped, lead.ends(call, wrapped, "The user declined this tool call.", true)]).toEqual([wrapped, { status: "failed", toolName: "mcp__servers__call", input: expect.anything(), output: GATEWAY_UNREAD }]);
      // And the gateway reads it the same way: had it been let through, it would have run nothing.
      const { ran, text } = await gatewayRuns(wrapped);
      expect([wrapped, ran, typeof text]).toEqual([wrapped, undefined, "string"]);
    }
    if (model === "Gemini") expect(lead.warned.length).toBe(6);
    // The lead's next call that can be read is asked about as usual.
    expect(lead.calls(lead.wraps("google", "gmail_send", MAIL)).asked?.input).toEqual(MAIL);
  });
}

test("a lead on Gemini: a tool called by its server's own name is asked about with its own arguments too, whichever way the harness wraps it", () => {
  const lead = gatewayLead("Gemini");
  const step = { site: "developer.example", button: "Register", does: "Registers the app" };
  // agy 1.5 adds a `toolSummary` of its own to a tool's input: no part of what the tool gets, or of what is approved.
  expect(lead.calls({ ...step, toolSummary: "Confirm the step" }, { server: "fleetd", tool: "confirm_step" }).asked).toMatchObject({ toolName: "mcp__fleetd__confirm_step", input: step });
  // An input that names the server and tool itself, its arguments as text.
  expect(lead.calls({ ServerName: "google", ToolName: "gmail_send", Arguments: JSON.stringify(MAIL) }, { name: "mcp_tool" }).asked).toMatchObject({ toolName: "mcp__google__gmail_send", input: MAIL });
  // Grok's `use_tool`.
  expect(lead.calls({ variant: "MCPTool", tool_name: "google__gmail_send", tool_input: MAIL }, { name: "use_tool" }).asked).toMatchObject({ toolName: "mcp__google__gmail_send", input: MAIL });
  // A call that is no MCP tool's keeps its input as the harness gave it.
  expect(lead.calls({ CommandLine: "git push", toolSummary: "Push" }, { name: "run_command" }).asked).toMatchObject({ toolName: "Bash", input: { CommandLine: "git push", toolSummary: "Push" } });
});
