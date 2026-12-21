import { expect, test } from "bun:test";
import { newSince, oneSwitch } from "../src/hub/mcp_servers/model.ts";
import { checkScope, mayChange, sameTransport } from "../src/hub/mcp_servers/rules.ts";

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
