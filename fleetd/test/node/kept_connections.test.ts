// A session its launch keeps to a few tools (a review's screen check) starts with only the bot's connections its list
// names, from the session's own record on the node: the others are not in its `--mcp-config`, and its claude reads no
// server from the folder it works in or the machine's own setup. A real session service over the stand-in host; what
// is read is the file and the arguments the session's claude was started with.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { automations } from "../../src/hub/automations/index.ts";
import { executors } from "../../src/hub/executor/index.ts";
import { found } from "../../src/hub/executor/sessions.ts";
import { mcpServers } from "../../src/hub/mcp_servers/index.ts";
import { policy, toolRules } from "../../src/hub/policy/index.ts";
import { CHECKER_TOOLS } from "../../src/hub/reviews/screens_rules.ts";
import { watchers } from "../../src/hub/watchers/index.ts";
import { googleTool, relayCall } from "../../src/node/actions/mcp_relay.ts";
import * as codex from "../../src/node/runner/codex_spec.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import type { SessionLaunch } from "../../src/shared/sessions.ts";
import { tempHome } from "../helpers.ts";
import { PROJECT, testHub } from "../hub-helpers.ts";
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

const argvFor = async (session: string) => {
  const argv = join(home.dir, "node", "hosts", session, "argv.json");
  return JSON.parse(readFileSync(await until(`${session}'s claude`, () => existsSync(argv) && argv), "utf8")) as string[];
};

/** The servers `session`'s claude was started with, and whether it was told to read no other. */
const started = async (session: string) => {
  const args = await argvFor(session);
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
  await ok("launch", { ...LAUNCH, sessionId: "named", runId: "k1", allowedTools: ["WebSearch", "mcp__acme__list_channels"], allowedOnly: true });
  expect(await started("named")).toEqual({ servers: ["acme", "fleetd"], strict: true });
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

test("a custom watcher the hub launches gets only the named connection and cannot send through it", async () => {
  const { hub, done } = testHub();
  const previous = found.toolRules;
  try {
    const read = "mcp__reports__v2__list_channels";
    const pages = "mcp__fleetd__reports__list_pages";
    const send = "mcp__reports__v2__send_message";
    const denied = "mcp__reports__v2__list_members";
    await Bun.write(join(home.dir, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["mcp__reports__v2"] } }));
    await Bun.write(join(repo, ".claude/settings.local.json"), JSON.stringify({ permissions: { allow: [send] } }));
    await Bun.write(join(repo, ".fleetd/policy.yaml"), `tools:\n  deny: ["${denied}"]\n`);
    found.toolRules = (h, r) => toolRules(policy(h), r);
    for (const name of ["reports", "reports__v2", "tracker", "fleetd__reports", "wiki"]) {
      mcpServers(hub).put({
        name, scope: { kind: "project", ...PROJECT }, enabled: true,
        roles: { lead: true, writers: false, reviewers: false },
        transport: { type: "stdio", command: "/bin/true" },
        ...(name === "wiki" ? { transport: { type: "http" as const, url: "https://example.org/mcp" }, oauth: { status: "signed_out" as const, issuer: "https://example.org" } } : {}),
        ...(name === "wiki" || name === "fleetd__reports" ? { integration: { readTools: ["list_pages"] } } : {}),
        ...(name === "reports__v2" ? { integration: { readTools: ["list_channels", "list_members"] } } : {}),
        updatedAt: new Date(hub.clock.now()).toISOString(),
      });
    }
    // Deliver the hub's actual launch unchanged to the session service.
    const ex = executors(hub);
    ex.rememberRunner(PROJECT.machineId, { runner: "claude", supported: ">=2", versionOk: true, login: "logged_in" });
    const launches: SessionLaunch[] = [];
    ex.callPatient = async (_, _op, call) => {
      if (call.op === "launch") launches.push(call);
      const reply = await service.handle({ id: "watch", call });
      if (!("ok" in reply.result)) throw new Error(JSON.stringify(reply.result));
      return reply.result.ok;
    };
    const [watch] = automations(hub).create({
      projectRef: PROJECT, name: "", prompt: "Check for new channels.", schedule: { tz: "UTC" },
      webhook: true, by: "human", confirmed: true, watch: { kind: "other", every: "hour" },
    });
    const [, run] = automations(hub).open(watch.automationId, { kind: "manual", by: "human" });
    const look = await watchers(hub).look(watch, run);
    expect(look.state, look.why).toBe("running");
    const { sessionId, mcp, prompt } = launches[0]!;
    expect(prompt).not.toContain("mcp__wiki__list_pages");
    expect(prompt).toContain(pages);
    const names = ["fleetd__reports", "reports__v2"];
    expect(service.store.session(sessionId)?.local).toMatchObject({ role: "plain", allowedOnly: true });
    expect(await started(sessionId)).toEqual({ servers: names, strict: true });
    // An older node takes this config as-is.
    expect(mcp?.userServers).toBe(false);
    expect(mcp?.servers?.map((server) => server.name)).toEqual(names);

    const args = await argvFor(sessionId);
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user,project,local");
    expect(args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"))).toEqual(["WebFetch", "WebSearch", pages, read, denied]);
    expect(args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--mcp-config"))).toContain(denied);
    // Claude ranks deny above ask and ask above both allow files.
    const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
    expect(settings.permissions.ask).toEqual(["mcp__fleetd__reports", "mcp__reports__v2"]);

    // The stand-in host asks about each tool, including the denied read. None waits for a card.
    await until("the first look to end", () => service.store.session(sessionId)?.summary.latestRun?.status === "completed");
    for (const tool of [read, pages, send, denied, "mcp__tracker__list_issues", "mcp__fleetd__report"]) {
      await ok("send", { sessionId, runId: tool, text: `tool:${tool} {}` });
      await until("the permission decision", () => service.store.run(sessionId, tool)?.status === "completed");
      expect(service.store.session(sessionId)?.summary.latestAssistantTail).toBe(tool === read || tool === pages ? `ok: ran ${tool}` : `ok: didn't run ${tool}`);
    }

    // A refresh contains the whole bot again. The shorter name must not join the watcher.
    await ok("stop", { sessionId, idle: true });
    await ok("send", { sessionId, runId: "refresh", text: "again", mcp: mcpServers(hub).sessionConfig(PROJECT) });
    await until("the refreshed session", () => service.store.run(sessionId, "refresh")?.status === "completed");
    expect(await started(sessionId)).toEqual({ servers: names, strict: true });
  } finally {
    found.toolRules = previous;
    done();
  }
});
