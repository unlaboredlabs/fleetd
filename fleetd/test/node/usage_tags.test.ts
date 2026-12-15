import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import * as installation from "../../src/node/runner/codex_install.ts";
import { usageTags } from "../../src/node/runner/claude_spec.ts";
import { geminiRelay } from "../../src/node/runner/host/gemini_relay.ts";
import { SessionService } from "../../src/node/sessions/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo, hubCalls, sealer, sessionConfig, until } from "./session-kit.ts";

test("a Gemini gateway gets tags even when it serves the requested model without an alias", async () => {
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new Response(request.headers.get("user-agent")) });
  const env = { GOOGLE_GEMINI_BASE_URL: gateway.url.origin, GEMINI_API_KEY: "fixture" };
  const relay = await geminiRelay({
    cwd: "/devbox", addDirs: [], mcpServers: [], model: "gemini-4-neon", effort: "high", stateFile: "/devbox/session",
    approval: false, authMethod: "gemini-api-key", deny: [], allow: [], ask: [],
  }, env, async () => Response.json({ models: [{ name: "models/gemini-4-neon" }] }), undefined, usageTags("bot", "thread"));
  try {
    const response = await fetch(`${env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/gemini-4-neon:generateContent`, { method: "POST", headers: { "user-agent": "devbox" } });
    expect(await response.text()).toBe("devbox fleetd-bot/bot fleetd-session/thread");
  } finally {
    relay?.stop();
    gateway.stop(true);
  }
});

test("Claude and Codex session hosts tag every gateway call with the bot and fleetd thread, even with no secrets to mask", async () => {
  const home = tempHome();
  const repo = join(home.dir, "repo");
  gitRepo(repo);
  const seen: string[] = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      seen.push(`${new URL(request.url).pathname} ${request.headers.get("user-agent")}`);
      return Response.json({});
    },
  });
  const client = join(home.dir, "client");
  const script = `${client}.ts`;
  writeFileSync(client, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  const agent = "devbox/1.0 " + "a".repeat(80);
  writeFileSync(script, `
async function post(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await fetch(url, { method: "POST", headers: { "user-agent": ${JSON.stringify(agent)} }, body: JSON.stringify({ model: "gpt-6.3-astra" }) });
  }
}
if (process.argv.includes("--settings")) {
  const settings = await Bun.file(process.argv[process.argv.indexOf("--settings") + 1]).json();
  await post(settings.env.ANTHROPIC_BASE_URL + "/v1/messages");
}
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
  if (method === "thread/start") await post(params.config.model_providers.fleetd.base_url + "/responses");
}
`);
  const config = sessionConfig(home.dir, { claudeBin: client, fleetd: [process.execPath, join(import.meta.dir, "../../src/main.ts")] });
  const boxKey = loadOrCreateBoxKey(config.home);
  const ensure = spyOn(installation, "ensureCodex").mockResolvedValue(client);
  const found = spyOn(installation, "foundCodex").mockReturnValue(client);
  const service = await SessionService.start({ ...config, boxKey });
  const { ok } = hubCalls(() => service);
  try {
    service.attach(() => {});
    await ok("project_upsert", { projectId: "checkout", title: "demo", workspaceRoot: repo });
    const endpoint = `http://127.0.0.1:${gateway.port}`;
    const account = { kind: "hub" };
    await ok("claude_account_secret", { account, set: { sealed: sealer(boxKey)("fixture"), endpoint } });
    writeFileSync(join(config.home, "openai-key.json"), JSON.stringify({ value: "fixture", endpoint: `${endpoint}/v1` }), { mode: 0o600 });
    const usageBotId = crypto.randomUUID();
    for (const codex of [false, true]) {
      const provider = codex ? { profile: "gpt", model: "gpt-6.3-astra", effort: "high", modelAccount: { provider: "openai", account } } : { claudeAccount: account };
      for (const tagged of [true, false]) {
        const sessionId = crypto.randomUUID();
        const start = seen.length;
        await ok("launch", {
          sessionId, projectId: "checkout", runtimeMode: "full-access", workspace: { type: "root" }, prompt: "hello", runId: sessionId,
          role: codex ? "worker" : "lead", ...provider, ...(tagged ? { usageBotId } : {}),
        });
        await until("two model requests", () => seen.length >= start + 2);
        const tags = tagged ? ` fleetd-bot/${usageBotId} fleetd-session/${sessionId}` : "";
        expect(seen.slice(start)).toEqual(Array(2).fill(`/v1/${codex ? "responses" : "messages"} ${agent}${tags}`));
      }
    }
  } finally {
    await service.stopAll();
    ensure.mockRestore();
    found.mockRestore();
    gateway.stop(true);
    home.done();
  }
}, 60_000);
