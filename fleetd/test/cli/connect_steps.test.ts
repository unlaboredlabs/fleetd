// `fleetd init`'s own Claude step against a stand-in hub client: the hub's API key is sealed here to each machine (never
// the agents' Mac), with Anthropic's own endpoint kept as none.
import { expect, test } from "bun:test";
import { boxesOf, claudeKey, endpointProblem, keyOf, sealTo } from "../../src/cli/setup/connect_steps.ts";
import { Checklist } from "../../src/cli/setup/checklist.ts";
import type { Ui } from "../../src/cli/setup/wizard.ts";
import type { McpClient } from "../../src/cli/mcp_client.ts";
import { openSealed, publicKeyOf } from "../../src/shared/sealed_box.ts";
import { walk } from "../../src/cli/setup/wizard.ts";
import { sentLine } from "../../src/cli/chat.ts";
import { Fleet } from "./fleet.ts";
import { cloneRepo, finish } from "../../src/cli/setup/hub_wizard.ts";

const model = { id: "claude", title: "Connect a model", status: "todo", need: { kind: "required" }, test: "Read the last Test" };
const options = (home: string) => ({ home, yes: false, withService: true, rejoin: false, mac: false });

test("the terminal shows how to release a held question only when it needs a model", () => {
  expect(sentLine({ leadWaiting: "Connect a model to start. Sign in in Settings." })).toContain("fleetd init --step claude");
  expect(sentLine({ leadWaiting: "No machine is online." })).not.toContain("--step claude");
});

test("a redirected workspace key isn't described as shown above", async () => {
  const fleet = new Fleet("redirect-key");
  try {
    await fleet.startHub();
    const result = await fleet.run(["workspace", "key", "create", "--human", "--name", "terminal"]);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("shown only once");
  } finally {
    await fleet.stop();
  }
}, 30_000);

test("Later is one model choice, with no second guide, sign-in or test", async () => {
  const fleet = new Fleet("model-later");
  try {
    const { client, calls } = hub({});
    const list = new Checklist();
    const prompts: string[][] = [];
    const terminal = ui({});
    terminal.select = async <Choice>(_list: Checklist, _prompt: string, choices: [Choice, string, string][]) => {
      prompts.push(choices.map(([, label]) => label));
      return choices.at(-1)![0];
    };
    expect(await walk(options(fleet.hubHome), terminal, list, client, model)).toBe("todo");
    expect(prompts).toEqual([["Sign in", "Use a Claude API key", "Later"]]);
    expect(calls).toEqual([]);
  } finally {
    await fleet.stop();
  }
});

test("without a working model the finish offers the terminal command instead of claiming readiness", () => {
  const list = new Checklist();
  const lines: string[] = [];
  list.rich = true;
  list.boxed = (title) => { lines.push(title); };
  list.outro = (_, next) => { lines.push(next); };
  const chat = 'fleetd chat devbox/hello "What should I look at first?" --wait --key-file /tmp/terminal.key';
  const summary = { hub: "http://127.0.0.1:4790", workers: ["devbox"], project: { title: "hello", machineId: "devbox" }, chat };
  finish(list, { ...summary, connected: false });
  expect(lines).toEqual(["Workspace running", `Connect a model to start hello: fleetd init --step claude\n   Then: ${chat}`]);
  lines.length = 0;
  finish(list, { ...summary, connected: true });
  expect(lines).toEqual(["fleetd is ready", chat]);
});

test("an unsuccessful clone offers Retry or another repo, logging in only on Retry", async () => {
  for (const retry of [false, true]) {
    const list = new Checklist();
    let signedIn = false;
    const commands: string[] = [];
    const terminal = ui({});
    terminal.select = async <Choice>(_list: Checklist, _prompt: string, choices: [Choice, string, string][]) => {
      expect(choices.map(([, label]) => label)).toEqual(["Retry", "Choose another repo"]);
      return choices[retry ? 0 : 1]![0];
    };
    const cloned = await cloneRepo(terminal, list, "org/private", "/src/private", {
      find: () => ({ bin: "gh", printed: "" }),
      install: async () => ({ bin: "gh" }),
      status: () => ({ ok: signedIn }),
      login: () => (signedIn = true),
    }, async (command) => {
      commands.push(command);
      return { ok: signedIn, said: "" };
    });
    expect(signedIn).toBe(retry);
    expect(cloned).toBe(retry);
    expect(commands[0]).toContain("git clone https://github.com/org/private");
    if (retry) expect(commands[1]).toBe("gh repo clone org/private /src/private");
    expect(list.failures()).toHaveLength(0);
  }
});

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const secretA = new Uint8Array(32).fill(7);
const secretB = new Uint8Array(32).fill(9);
const machines = [
  { machineId: "devbox", boxPubKey: b64(publicKeyOf(secretA)) },
  { machineId: "hosted", boxPubKey: b64(publicKeyOf(secretB)), runner: true },
  { machineId: "mac", boxPubKey: b64(publicKeyOf(secretB)), agentsMac: true },
  { machineId: "old" },
];

/** A hub that answers `tools` in turn per tool, recording each call. */
function hub(tools: Record<string, unknown[]>) {
  const calls: [string, any][] = [];
  const client = {
    callTool: async (tool: string, input: unknown) => {
      calls.push([tool, input]);
      const answers = tools[tool];
      if (answers === undefined || answers.length === 0) throw new Error(`${tool} not found`);
      return { isError: false, body: answers.length > 1 ? answers.shift() : answers[0] };
    },
  } as unknown as McpClient;
  return { client, calls };
}

const ui = (answers: { endpoint?: string; key?: string; confirm?: boolean }): Ui =>
  ({
    interactive: true,
    input: async (_l: unknown, _p: string, fallback: string) => answers.endpoint ?? fallback,
    secret: async () => answers.key ?? "",
    confirm: async () => answers.confirm ?? false,
  }) as unknown as Ui;

test("key and sign-in choices test the connection without another prompt and return the test status", async () => {
  for (const choice of ["key", "login"]) {
    const status = choice === "key" ? "look" : "done";
    const { client, calls } = hub({
      fleetd_status: [{ machines }],
      claude_hub_api_set: [{}],
      machine_claude_login: [{ loginUrl: "https://example.com/login" }, { loggedIn: true }],
      setup_test: [{ step: { ...model, status } }],
    });
    const terminal = ui({ key: "test-input" });
    terminal.select = async <Choice>(_list: Checklist, _prompt: string, choices: [Choice, string, string][]) => choices.find(([value]) => value === choice)![0];
    const list = new Checklist();
    const opts = { ...options("/unused"), previous: { listen: "", url: "", machines: { devbox: { local: true, platform: "linux" as const, home: "", configHome: "", sshHost: "", uid: 1 } } } };
    expect(await walk(opts, terminal, list, client, model, (use) => use(client))).toBe(status);
    expect(calls.map(([tool]) => tool)).toEqual(choice === "key"
      ? ["fleetd_status", "claude_hub_api_set", "setup_test"]
      : ["machine_claude_login", "machine_claude_login", "setup_test"]);
    expect(calls.at(-1)?.[1]).toEqual({ step: "claude" });
  }
});

test("the key is sealed to each machine's box key, the agents' Mac never; a pasted line is trimmed", () => {
  const boxes = boxesOf(machines);
  expect(boxes.map((b) => b.machineId)).toEqual(["devbox", "hosted"]);
  const sealed = sealTo(boxes, "sk-ant-api03-standin");
  expect(new TextDecoder().decode(openSealed(secretA, Buffer.from(sealed[0]!.sealed, "base64"))!)).toBe("sk-ant-api03-standin");
  expect(new TextDecoder().decode(openSealed(secretB, Buffer.from(sealed[1]!.sealed, "base64"))!)).toBe("sk-ant-api03-standin");
  expect(keyOf(' "sk-ant-api03-x"\n')).toBe("sk-ant-api03-x");
  expect(keyOf("two words")).toBeUndefined();
  expect(keyOf("")).toBeUndefined();
  expect(endpointProblem("http://100.101.102.103:8317")).toBeUndefined();
  expect(endpointProblem("http://devbox.tail1234.ts.net:8317/v1")).toBeUndefined();
  expect(endpointProblem("100.101.102.103:8317")).toBe("the endpoint must start with https:// or http://");
  expect(endpointProblem("http://example.com")).toMatch(/^the endpoint must start with https:\/\//u);
});

test("Anthropic's own endpoint, as prefilled, is saved as none", async () => {
  const { client, calls } = hub({ fleetd_status: [{ machines }], claude_hub_api_set: [{}] });
  expect(await claudeKey(ui({ key: "sk-ant-api03-standin" }), new Checklist(), client, (use) => use(client))).toBe(true);
  const set = calls.find(([t]) => t === "claude_hub_api_set")?.[1];
  expect(set.endpoint).toBeUndefined();
  expect(set.sealed.map((s: { machineId: string }) => s.machineId)).toEqual(["devbox", "hosted"]);
  expect(JSON.stringify(calls)).not.toContain("sk-ant-api03-standin");
  expect(calls.some(([t]) => t === "tailnet_get")).toBe(false);
});

test("the save speaks for the workspace's owner, as only a person who administers it may, through a key revoked after", async () => {
  const { connect } = await import("../../src/cli/setup/doctor.ts");
  const { asOwner } = await import("../../src/cli/setup/connect_steps.ts");
  const { callFor } = await import("../../src/cli/setup/steps.ts");
  const { listKeys, openHub } = await import("../../src/cli/store.ts");
  const fleet = new Fleet("connect-steps");
  try {
    await fleet.startHub();
    const set = (c: McpClient) => callFor(c, "claude_hub_api_set", { sealed: [], endpoint: "http://100.101.102.103:8317" }, 30_000);
    // The CLI's own key is an agent's: the hub refuses it this.
    await expect(set(await connect(fleet.hubHome))).rejects.toMatchObject({ message: expect.stringContaining("owners and admins") });
    // As the owner, the hub takes the call: it has no key yet to keep under a new endpoint, so it says that instead.
    await expect(asOwner(fleet.hubHome, set)).rejects.toMatchObject({ message: "The workspace has no API key to keep." });
    const db = openHub(fleet.hubHome);
    try {
      const made = listKeys(db).filter((k) => k.name === "fleetd init");
      expect(made).toHaveLength(1);
      expect([made[0]!.kind, made[0]!.revokedAt === undefined]).toEqual(["human", false]);
    } finally {
      db.conn.close();
    }
  } finally {
    await fleet.stop();
  }
}, 60_000);
