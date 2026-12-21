import { expect, test } from "bun:test";
import { verdict } from "../src/hub/integrations/policy.ts";
import { newSince, oneSwitch } from "../src/hub/mcp_servers/model.ts";
import { checkScope, mayChange, sameTransport } from "../src/hub/mcp_servers/rules.ts";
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
