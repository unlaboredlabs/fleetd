import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle, type LeadDeps } from "../src/cli/agent_mcp/index.ts";
import { codeQuestion } from "../src/cli/agent_mcp/code_question.ts";
import { projectSettings } from "../src/hub/projects/settings.ts";
import { mcpServers } from "../src/node/runner/antigravity_spec.ts";
import { fleetdServer } from "../src/node/sessions/index.ts";
import { CODE_CHECKOUT, writerBase, writerRule } from "../src/shared/lean_writer.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

test("the bot override takes precedence; only writers get the checkout rule", async () => {
  expect(writerRule("trunk", "0")).toBe("");
  expect(writerBase(writerRule("trunk", "1"))).toBe("trunk");
  const kit = tasksKit();
  try {
    projectSettings(kit.hub).envApply(P, [{ name: "SPEED_LEAN_WRITERS", value: "1", bytes: 1 }], [], new Date(0).toISOString());
    void kit.t.run();
    await kit.spawn("Implement");
    await until(() => kit.ports.launches.length === 1);
    await kit.spawn("Investigate", "read");
    await until(() => kit.ports.launches.length === 2);
    const [writer, reader] = kit.ports.launches;
    expect(writerBase(writer?.request.systemPrompt)).toBeDefined();
    expect(writerBase(reader?.request.systemPrompt)).toBeUndefined();
  } finally {
    kit.hub.shutdown.abort();
  }
});

test("the worker MCP keeps lookup through Claude's prompt-file fallback and ACP conversion", async () => {
  const local = { cwd: "/checkout", branch: "writer", systemPrompt: writerRule("main", "1") };
  const entry = fleetdServer(["fleetd"], "worker", "sock", "thread", local)!;
  const config = JSON.stringify({ mcpServers: { fleetd: entry } });
  const [acp] = mcpServers(config) as { env: { name: string; value: string }[] }[];
  const checkouts = [entry.env[CODE_CHECKOUT], acp!.env.find(pair => pair.name === CODE_CHECKOUT)?.value];
  for (const checkout of checkouts) {
    expect(checkout).toBe(local.cwd);
    const list = await handle("worker", { id: 1, method: "tools/list" }, { checkout, cwd: "/", thread: undefined, pwd: undefined, sock: undefined, send: async () => ({}) });
    expect(JSON.stringify(list)).toContain("code_question");
  }
  for (const disabled of [{ ...local, branch: undefined }, { ...local, systemPrompt: "" }]) {
    expect(fleetdServer(["fleetd"], "worker", "sock", "thread", disabled)!.env).not.toHaveProperty(CODE_CHECKOUT);
  }
});

test("worker MCP searches the pinned checkout, including dirty callers and new tests, without a hub call", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "code-question-"));
  try {
    const git = (...args: string[]) => {
      const run = Bun.spawnSync(["git", "-c", "user.name=devbox", "-c", "user.email=devbox@example.test", ...args], { cwd: checkout });
      if (run.exitCode) throw new Error(run.stderr.toString());
    };
    git("init", "-q");
    writeFileSync(join(checkout, "a.ts"), "export function lookup() {}\n");
    git("add", "a.ts");
    git("commit", "-qm", "Introduce lookup");
    writeFileSync(join(checkout, "a.ts"), "export function lookup() {}\nlookup();\nlookupOptions();\n");
    writeFileSync(join(checkout, "a.test.ts"), "lookup();\n".repeat(500));
    const deps: LeadDeps = { cwd: process.cwd(), checkout, thread: undefined, pwd: undefined, sock: undefined, send: async () => { throw new Error("unexpected call"); } };
    const list = { id: 1, method: "tools/list" };
    expect(JSON.stringify(await handle("lead", list, deps))).not.toContain("code_question");
    expect(JSON.stringify(await handle("worker", list, { ...deps, checkout: undefined }))).not.toContain("code_question");
    expect(JSON.stringify(await handle("worker", list, deps))).toContain("code_question");
    const params = { name: "code_question", arguments: { symbol: "lookup" } };
    const reply = JSON.stringify(await handle("worker", { id: 2, method: "tools/call", params }, deps));
    for (const part of ["definitions:", "a.ts:1", "Introduce lookup", "callers:", "a.ts:2", "uncommitted", "tests:", "a.test.ts:1"]) expect(reply).toContain(part);
    expect(reply).not.toContain("a.test.ts:7");
    expect(reply).not.toContain("lookupOptions");
    writeFileSync(join(checkout, "a.ts"), "lookup = 42\n");
    expect(JSON.stringify(await codeQuestion(checkout, "lookup"))).not.toContain("Introduce lookup");
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("unsupported checkout falls back to literal search, not shell or regex syntax", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "literal-"));
  try {
    writeFileSync(join(checkout, "config.xyz"), "--flag=[hello]\n");
    expect(JSON.stringify(await codeQuestion(checkout, "--flag=[hello]"))).toContain("config.xyz:1");
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
