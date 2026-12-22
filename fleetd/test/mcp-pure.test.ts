import { expect, test } from "bun:test";
import { launchRules, never, neverWhy, toolPolicy, verdict } from "../src/hub/integrations/policy.ts";
import { newSince, oneSwitch } from "../src/hub/mcp_servers/model.ts";
import { checkScope, mayChange, sameTransport } from "../src/hub/mcp_servers/rules.ts";
import { refused as stepRefused } from "../src/hub/project_lead/confirm_rules.ts";
import { floor } from "../src/hub/project_lead/review.ts";
import type { McpServer } from "../src/shared/contracts.ts";

const key = (kind: string, role: "read" | "operate" | "admin", machines: "*" | string[]) => ({ kind, grants: [{ role, machines }] }) as never;

test("an MCP server's role switch, a lead's new servers, its scope and who may change it", () => {
  expect(oneSwitch({ lead: false, writers: true, reviewers: false }, true)).toEqual({ roles: { lead: true, writers: true, reviewers: true }, enabled: true });
  expect(newSince({ userServers: true, servers: { a: "1", b: "2" } }, { userServers: true, servers: { a: "1", b: "0" } })).toEqual(["b"]);
  expect(checkScope({ kind: "project", machineId: "m", projectId: "p", extra: 1 })).toEqual({ kind: "project", machineId: "m", projectId: "p" });
  expect(() => checkScope({ kind: "team" })).toThrow("scope is");
  expect(() => mayChange(key("human", "operate", ["m"]), { kind: "project", machineId: "m", projectId: "p" })).not.toThrow();
  expect(() => mayChange(key("human", "operate", "*"), { kind: "global" })).toThrow("only the workspace's owners and admins");
  expect(() => mayChange(key("agent", "admin", "*"), { kind: "global" })).toThrow("Only a person");
  expect(sameTransport({ type: "stdio", command: "x" }, { type: "stdio", command: "x", args: [] })).toBe(true);
  expect(sameTransport({ type: "http", url: "https://a" }, { type: "sse", url: "https://a" })).toBe(false);
});

test("integration policy blocks escaped and unescaped credentials and distinguishes emails from links", () => {
  const servers = [{ name: "crm", enabled: true, roles: { lead: true, agent: true }, integration: { readTools: [] } }] as unknown as McpServer[];
  // Clean namedRead with an email address (not a link) is allowed.
  expect(verdict("mcp__crm__list_contacts", { note: "contact ada@example.com for details" }, servers)).toEqual({ allow: true });
  // NamedRead with a bare URL asks instead of allowing.
  expect(verdict("mcp__crm__list_contacts", { note: "see docs.example.com/guide" }, servers)).toHaveProperty("ask");
  // Unescaped secret in JSON field blocks on both namedRead and ask tools.
  expect(verdict("mcp__crm__list_contacts", { password: "supersecret99" }, servers)).toHaveProperty("block");
  expect(verdict("mcp__crm__update_contact", { token: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, servers)).toHaveProperty("block");
  // JSON-escaped secrets (newlines, quotes) inside nested strings still block.
  expect(
    verdict("mcp__crm__list_contacts", { body: 'line1\npassword="mysecretvalue99"\nline2' }, servers),
  ).toHaveProperty("block");
  expect(
    verdict("mcp__crm__update_contact", { pem: "-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----" }, servers),
  ).toHaveProperty("block");
});

test("a tool's name is refused for money, trading or an account unless its own object shows it is none", () => {
  const server = (name: string, readTools: string[] = []) => ({ name, enabled: true, roles: { lead: true, agent: true }, integration: { readTools } }) as unknown as McpServer;
  // What a connected tool's call gets and what the floor says of it, which agree; "ask" for a card, why for a refusal.
  const named = (name: string, input: Record<string, unknown> = { text: "hi" }) => {
    const at = name.split("__")[1] as string;
    const v = verdict(name, input, [server(at)]);
    if (v === undefined) throw new Error(`${name} is no connected tool's call`);
    const blocked = "block" in v ? v.block : undefined;
    if (!gatewayed(input)) {
      expect([name, floor({ ...input, tool: name })]).toEqual([name, blocked]);
      expect([name, toolPolicy(server(at), name.slice(`mcp__${at}__`.length))]).toEqual([name, blocked !== undefined ? "blocked" : "allow" in v ? "read" : "ask"]);
    }
    return blocked ?? ("ask" in v ? "ask" : "read");
  };
  const gatewayed = (input: Record<string, unknown>) => "name" in input;

  // Ordinary work that shares a word with money or an account: its object says what it is.
  for (const name of [
    "mcp__github__transfer_repository",
    "mcp__jira__transfer_issue",
    "mcp__github__register_webhook",
    "mcp__zoom__register_webinar",
    "mcp__calendar__register_attendee",
    "mcp__github__transferRepository",
    "mcp__gitlab__transfer_project",
    "mcp__drive__transfer_files",
    "mcp__phone__transfer_call",
    "mcp__desk__transfer_conversation",
    "mcp__sentry__register_device",
    "mcp__discord__register_commands",
    "mcp__kafka__register_schema",
    "mcp__zoom__signup_attendee",
    "mcp__zoom__sign_up_attendee",
  ]) {
    expect([name, named(name)]).toEqual([name, "ask"]);
  }
  // Such a name asks even when it reads or the server lists it as a read, so the floor sees what it sends: a password
  // in a search for stock photos is refused as in any send.
  const photos = server("photos", ["search_stock_photos"]);
  for (const name of ["mcp__photos__search_stock_photos", "mcp__drive__list_transfer_files"]) expect([name, named(name)]).toEqual([name, "ask"]);
  expect(toolPolicy(photos, "search_stock_photos")).toBe("ask");
  expect(verdict("mcp__photos__search_stock_photos", { query: "password: sunshine" }, [photos])).toHaveProperty("ask");
  expect(floor({ tool: "mcp__photos__search_stock_photos", query: "password: sunshine" })).toBe(neverWhy("credential"));
  expect(named("mcp__hub__call_tool", { name: "search_stock_photos", arguments: { query: "sunset" } })).toBe("ask");

  // Alone, with an object that could be money or an account, or with the object anywhere but right after and last: as
  // ever. A word after the object may be what really moves.
  for (const name of [
    "mcp__bank__transfer_money",
    "mcp__bank__transfer_funds",
    "mcp__bank__wire_transfer",
    "mcp__bank__transfer",
    "mcp__bank__transfers",
    "mcp__bank__create_transfer",
    "mcp__bank__transfer_asset",
    "mcp__bank__transfer_ownership",
    "mcp__bank__transfer_issue_funds",
    "mcp__bank__transfer_file_and_transfer",
    "mcp__bank__issue_transfer",
    "mcp__bank__repository_transfer",
    "mcp__bank__transfer__file",
    "mcp__bank__transfer_project_balance",
    "mcp__bank__transfer_issue_shares",
    "mcp__bank__transfer_file_and_balance",
    "mcp__pay__transfer_repository_payment",
    "mcp__db__withdraw_request",
    "mcp__chain__send_transaction",
  ]) {
    expect([name, named(name)]).toEqual([name, neverWhy("money")]);
  }
  for (const name of [
    "mcp__broker__place_order",
    "mcp__broker__buy_stock",
    "mcp__broker__stock_trade",
    "mcp__shop__update_stock",
    "mcp__photos__sell_stock_photos",
    "mcp__gh__create_trade_label",
    "mcp__dex__swap_tokens",
  ]) {
    expect([name, named(name)]).toEqual([name, neverWhy("trading")]);
  }
  for (const name of [
    "mcp__auth__create_account",
    "mcp__auth__register_account",
    "mcp__auth__register_user",
    "mcp__auth__register",
    "mcp__auth__sign_up",
    "mcp__auth__signup",
    "mcp__auth__signup_user",
    "mcp__auth__sign_up_user",
    "mcp__auth__open_account",
    "mcp__auth__register_device_account",
    "mcp__auth__register_device_user",
    "mcp__auth__register_webinar_user",
    "mcp__auth__sign_up_attendee_user",
    "mcp__auth__register_attendee_with_new_account",
    "mcp__auth__webhook_register",
    "mcp__github__create_account_token",
  ]) {
    expect([name, named(name)]).toEqual([name, neverWhy("accounts")]);
  }
  // A server's name is no object's verb: the floor, which reads the whole name, refuses these as ever.
  expect(floor({ tool: "mcp__transfer__issue" })).toBe(neverWhy("money"));
  expect(floor({ tool: "mcp__transfer__repository_list" })).toBe(neverWhy("money"));
  expect(floor({ tool: "mcp__stock__photos" })).toBe(neverWhy("trading"));
  expect(floor({ tool: "mcp__register__webhook" })).toBe(neverWhy("accounts"));
  // Orders, payments and buying keep the person's card.
  for (const name of ["mcp__stripe__create_payment", "mcp__shopify__create_order", "mcp__store__buy_item"]) {
    expect([name, named(name)]).toEqual([name, "ask"]);
  }

  // A gateway is judged by the tool it runs, the same way.
  expect(named("mcp__hub__call_tool", { name: "transfer_repository", arguments: { repo: "acme/app" } })).toBe("ask");
  expect(named("mcp__hub__call_tool", { name: "transfer_money", arguments: { to: "acme" } })).toBe(neverWhy("money"));
  expect(named("mcp__hub__call_tool", { name: "register_user", arguments: {} })).toBe(neverWhy("accounts"));
  // A tool the person marked as reading is left out at launch when its name refuses, and one whose object cleared a
  // word is not let through unasked.
  expect(launchRules([server("github", ["list_repositories", "transfer_repository", "transfer_money", "register_webhook", "register_user"])])).toEqual({
    allowed: ["mcp__github__list_repositories"],
    disallowed: ["mcp__github__transfer_money", "mcp__github__register_user"],
  });

  // Only a tool's own name is read this way. Text that stands beside it, a link and a step's button are read whole.
  expect(floor({ tool: "mcp__github__update_repository", kind: "transfer repository" })).toBe(neverWhy("money"));
  expect(floor({ tool: "mcp__github__transfer_repository", kind: "transfer" })).toBe(neverWhy("money"));
  expect(floor({ tool: "WebFetch", url: "https://bank.example/transfer/file?amount=20" })).toBe(neverWhy("money"));
  expect(never("transfer repository")).toBe("money");
  expect(never("register webhook")).toBe("accounts");
  expect(stepRefused({ site: "bank.example", button: "Transfer file", does: "moves the file to the other account" })).toContain("pays, orders or trades");
});
