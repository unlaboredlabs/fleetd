// A session its launch keeps to a few tools (a review's screen check) starts with only the bot's connections its list
// names, from the session's own record on the node: the others are not in its `--mcp-config`, and its claude reads no
// server from the folder it works in or the machine's own setup. A real session service over the stand-in host; what
// is read is the file and the arguments the session's claude was started with.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECKER_TOOLS } from "../../src/hub/reviews/screens_rules.ts";
import { googleTool, relayCall } from "../../src/node/actions/mcp_relay.ts";
import * as codex from "../../src/node/runner/codex_spec.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sessionConfig, until } from "./session-kit.ts";

const home = tempHome();
const repo = join(home.dir, "repo");
let service: SessionService;
setDefaultTimeout(30_000);
const { ok } = hubCalls(() => service);

const connection = (name: string) => ({ name, secrets: { kind: "global" }, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "stdio", command: "/bin/true", args: [] } });
/** The bot's connections as the hub gives them to every agent of the reviewer's role (hub/mcp_servers `sessionConfig`). */
const MCP = { userServers: true, servers: [connection("acme"), connection("tracker")] };
const LAUNCH = { projectId: "p1", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "one", role: "worker", mcpRole: "reviewer", mcp: MCP };

/** The servers `session`'s claude was started with, and whether it was told to read no other. */
const started = async (session: string) => {
  const argv = join(home.dir, "node", "hosts", session, "argv.json");
  const args = JSON.parse(readFileSync(await until(`${session}'s claude`, () => existsSync(argv) && argv), "utf8")) as string[];
  const file = args[args.indexOf("--mcp-config") + 1]!;
  return { servers: Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers).sort(), strict: args.includes("--strict-mcp-config") };
};

beforeAll(async () => {
  gitRepo(repo);
  service = await SessionService.start(sessionConfig(home.dir));
  service.attach(() => {});
  await ok("project_upsert", { projectId: "p1", title: "demo", workspaceRoot: repo });
});

afterAll(async () => {
  await service.stopAll();
  home.done();
});

test("a screen check starts with fleetd's own server alone: none of the bot's connections, and no server from the folder or the machine", async () => {
  await ok("launch", { ...LAUNCH, sessionId: "check", runId: "c1", allowedTools: [...CHECKER_TOOLS], allowedOnly: true });
  expect(await started("check")).toEqual({ servers: ["fleetd"], strict: true });
});

test("a kept session whose list names a connection, by a tool of it or whole, starts with that one and no other", async () => {
  await ok("launch", { ...LAUNCH, sessionId: "watch", runId: "k1", allowedTools: ["WebSearch", "mcp__acme__list_channels"], allowedOnly: true });
  expect(await started("watch")).toEqual({ servers: ["acme", "fleetd"], strict: true });
  await ok("launch", { ...LAUNCH, sessionId: "whole", runId: "k2", allowedTools: ["mcp__tracker"], allowedOnly: true });
  expect(await started("whole")).toEqual({ servers: ["fleetd", "tracker"], strict: true });
  // A name that only begins like a connection's is not that connection.
  await ok("launch", { ...LAUNCH, sessionId: "near", runId: "k3", allowedTools: ["mcp__acme2__read", "mcp__acm"], allowedOnly: true });
  expect(await started("near")).toEqual({ servers: ["fleetd"], strict: true });
});

test("a kept session launched with no connections at all, as an approval check is, reads none from the folder or the machine either", async () => {
  await ok("launch", { projectId: "p1", runtimeMode: "approval-required", workspace: { type: "root" }, prompt: "one", role: "plain", sessionId: "plain", runId: "p1", allowedTools: [], allowedOnly: true });
  expect(await started("plain")).toEqual({ servers: [], strict: true });
});

test("connections the workspace sends later don't reach a kept session's next start either", async () => {
  await ok("stop", { sessionId: "check", idle: true });
  await ok("send", { sessionId: "check", runId: "c2", text: "again", mcp: { userServers: true, servers: [...MCP.servers, connection("later")] } });
  await until("its second run", () => service.store.runs("check").find((r) => r.id === "c2"));
  const kept = JSON.parse(readFileSync(join(home.dir, "node", "sessions", "check", "mcp.json"), "utf8"));
  expect(Object.keys(kept.mcpServers)).toEqual(["fleetd"]);
});

test("an ordinary agent keeps every connection of its role, and its machine's own servers", async () => {
  await ok("launch", { ...LAUNCH, sessionId: "reviewer", runId: "r1" });
  expect(await started("reviewer")).toEqual({ servers: ["acme", "fleetd", "tracker"], strict: false });
});

test("a connection the workspace reaches or signs in for (Google) is the same: the node sends a kept session's call on only for one its list names, whoever writes the frame", async () => {
  const google = { ...connection("google"), transport: { type: "http", url: "https://workspace.google.com/" }, oauth: true, provider: "composio" };
  const mcp = { userServers: true, servers: [connection("acme"), google] };
  await ok("launch", { ...LAUNCH, mcp, sessionId: "check-g", runId: "g1", allowedTools: [...CHECKER_TOOLS], allowedOnly: true });
  await ok("launch", { ...LAUNCH, mcp, sessionId: "reader-g", runId: "g2", allowedTools: ["mcp__google__gmail_search"], allowedOnly: true });
  await ok("launch", { ...LAUNCH, mcp, sessionId: "reviewer-g", runId: "g3" });
  expect((await started("check-g")).servers).toEqual(["fleetd"]);
  expect((await started("reader-g")).servers).toEqual(["fleetd", "google"]);
  expect((await started("reviewer-g")).servers).toEqual(["acme", "fleetd", "google"]);
  // The node as the relay's calls reach it: the workspace stand-in records what was sent on.
  const sent: string[] = [];
  const node = { home: join(home.dir, "node"), area: () => ({ leadCall: async (op: string, _args: unknown, opts: { threadId?: string }) => (sent.push(`${opts.threadId}: ${op}`), { id: "x", result: { content: [{ type: "text", text: "3 unread" }] } }) }) } as unknown as Parameters<typeof googleTool>[0];
  const search = { server: "google", tool: "gmail_search", arguments: { query: "is:unread" } };
  expect(await googleTool(node, "check-g", search)).toEqual({ content: [{ type: "text", text: "google isn't one of this session's connections. Carry on without it and say so in your result." }], isError: true });
  expect(sent).toEqual([]);
  expect(await googleTool(node, "reader-g", search)).toEqual({ content: [{ type: "text", text: "3 unread" }] });
  expect(await googleTool(node, "reviewer-g", search)).toEqual({ content: [{ type: "text", text: "3 unread" }] });
  expect(sent).toEqual(["reader-g: google_tool", "reviewer-g: google_tool"]);
  // Its sign-in's headers are refused the same way, from the same record.
  expect(await relayCall(node.home, "check-g", { op: "mcp_header", server: "google" }, async () => ({}))).toMatchObject({ refused: "google isn't one of this session's signed-in servers" });
});

test("a kept session on Codex is started with its folder not trusted, so Codex reads no server from the folder's own settings file; an ordinary one is left as it is", () => {
  // Run on the pinned Codex in codex_kept_tools_live.test.ts; here, what the launch tells it.
  const launch = (allowedOnly: boolean) => codex.spec({
    cwd: repo, addDirs: [], model: "gpt-6.3-astra", effort: "high", approval: true, allowedOnly, deny: [], allow: [...CHECKER_TOOLS], ask: [],
    stateFile: join(home.dir, "thread"), apiKey: true, mcpConfig: JSON.stringify({ mcpServers: {} }),
  }).config.projects;
  expect(launch(true)).toEqual({ [repo]: { trust_level: "untrusted" } });
  expect(launch(false)).toBeUndefined();
});
