// node/agents_mac: the agents' Mac's setup checks and grants, as crates/fleetd/src/node/agents_mac/tests.rs and
// grants.rs's tests have them. The Mac is a stand-in Probe: nothing here runs a Mac's command or asks macOS anything.
import { afterEach, expect, test } from "bun:test";
import { sessionCallAllowed, toolOnly, TOOL_ONLY } from "../src/node/agents_mac/index.ts";
import { installNode } from "../src/node/agents_mac/tools.ts";
import { tempHome } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
const scratch = () => {
  const h = tempHome();
  cleanups.push(h.done);
  return h.dir;
};

test("the Mac lists no call that carries a secret, a claude or a bot, and its tool only while it is on", () => {
  const all = ["self_update", "session_ios", "claude_accounts", "onepassword", "mcp_servers", "assistant", "order_env", "claude_login", "link_deflate"];
  expect(toolOnly(all, false)).toEqual(["agents_mac", "self_update", "session_ios", "link_deflate"]);
  expect(toolOnly(["self_update", "mac_tool"], true)).toEqual(["agents_mac", "self_update", "mac_tool"]);
  expect(toolOnly(["self_update"], true)).toEqual(["agents_mac", "self_update", "mac_tool"]);
  expect(toolOnly(["self_update", "mac_tool"], false)).toEqual(["agents_mac", "self_update"]);
  expect(sessionCallAllowed({ op: "runner_info" })).toBe(true);
  expect(sessionCallAllowed({ op: "project_remove" })).toBe(true);
  for (const op of ["project_upsert", "repo_scan", "claude_models"]) expect(sessionCallAllowed({ op })).toBe(false);
  expect(TOOL_ONLY).toContain("is a tool for agents on other machines");
});

test("the Mac's pinned Node.js is checked by digest before it is unpacked", async () => {
  const home = scratch();
  const fetcher = (async () => new Response("not node")) as unknown as typeof fetch;
  await expect(installNode(home, fetcher, "arm64")).rejects.toThrow("is not the pinned one");
  const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  await expect(installNode(home, down, "arm64")).rejects.toThrow("cannot download Node.js: HTTP status 503");
});
