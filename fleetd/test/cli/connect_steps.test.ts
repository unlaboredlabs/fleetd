// `fleetd init`'s "Connect a model" against a stand-in hub client: a company's key or an own endpoint's is sealed here to
// each machine (never the agents' Mac) and tested before it is said to work, and a sign-in ends at its own page.
import { expect, test } from "bun:test";
import { type AsAdmin, boxesOf, companyKey, companySignIn, endpointProblem, ownEndpoint, sealTo } from "../../src/cli/setup/connect_steps.ts";
import type { McpClient } from "../../src/cli/mcp_client.ts";
import { Checklist } from "../../src/cli/setup/checklist.ts";
import { Ui, walk } from "../../src/cli/setup/wizard.ts";
import { openSealed, publicKeyOf } from "../../src/shared/sealed_box.ts";
import { Fleet } from "./fleet.ts";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const secretA = new Uint8Array(32).fill(7);
const secretB = new Uint8Array(32).fill(9);
const machines = [
  { machineId: "devbox", boxPubKey: b64(publicKeyOf(secretA)) },
  { machineId: "hosted", boxPubKey: b64(publicKeyOf(secretB)), runner: true },
  { machineId: "mac", boxPubKey: b64(publicKeyOf(secretB)), agentsMac: true },
  { machineId: "old" },
];

test("the key is sealed to each machine's box key, the agents' Mac never; a pasted line is trimmed", () => {
  const boxes = boxesOf(machines);
  expect(boxes.map((b) => b.machineId)).toEqual(["devbox", "hosted"]);
  const sealed = sealTo(boxes, "sk-ant-api03-standin");
  expect(new TextDecoder().decode(openSealed(secretA, Buffer.from(sealed[0]!.sealed, "base64"))!)).toBe("sk-ant-api03-standin");
  expect(new TextDecoder().decode(openSealed(secretB, Buffer.from(sealed[1]!.sealed, "base64"))!)).toBe("sk-ant-api03-standin");
  expect(endpointProblem("http://100.101.102.103:8317")).toBeUndefined();
  expect(endpointProblem("http://devbox.tail1234.ts.net:8317/v1")).toBeUndefined();
  expect(endpointProblem("100.101.102.103:8317")).toBe("the endpoint must start with https:// or http://");
  expect(endpointProblem("http://example.com")).toMatch(/^the endpoint must start with https:\/\//u);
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

/** A person at the terminal who answers each prompt in turn: `answers` by the start of the prompt's words, a list one
 * answer each time it is asked. */
class Typed extends Ui {
  readonly asked: string[] = [];
  constructor(private readonly answers: Record<string, string | string[]>) {
    super(true);
  }
  private take(prompt: string, check?: (s: string) => string | undefined): string {
    this.asked.push(prompt);
    const found = Object.entries(this.answers).find(([start]) => prompt.startsWith(start));
    if (found === undefined) throw new Error(`nobody answers "${prompt}"`);
    const typed = Array.isArray(found[1]) ? found[1].shift() : found[1];
    if (typed === undefined) throw new Error(`"${prompt}" was asked once too often`);
    const problem = check?.(typed);
    if (problem !== undefined) throw new Error(`${prompt}: ${problem}`);
    return typed;
  }
  override input(_: Checklist, prompt: string, fallback: string, __: string, check: (s: string) => string | undefined): Promise<string> {
    const typed = Object.keys(this.answers).some((start) => prompt.startsWith(start));
    return Promise.resolve(typed ? this.take(prompt, check) : fallback);
  }
  override secret(_: Checklist, prompt: string): Promise<string> {
    return Promise.resolve(this.take(prompt));
  }
  override select<T>(_: Checklist, prompt: string, items: [T, string, string][]): Promise<T> {
    const label = this.take(prompt);
    return Promise.resolve(items.find(([, l]) => l === label)![0]);
  }
  override async lineUntil(_: Checklist, prompt: string, __: string, ended: () => Promise<boolean>): Promise<"ended"> {
    this.asked.push(prompt);
    while (!(await ended())) await Bun.sleep(1);
    return "ended";
  }
}

type Said = { tool: string; input: any };
/** A hub that answers each tool as `answer` says, with the machines above. */
function standIn(answer: Record<string, (input: any) => unknown>) {
  const said: Said[] = [];
  const client = {
    callTool: (tool: string, input: any) => {
      if (tool === "fleetd_status") return Promise.resolve({ isError: false, body: { machines } });
      said.push({ tool, input });
      return Promise.resolve({ isError: false, body: answer[tool]!(input) });
    },
  } as unknown as McpClient;
  const admin: AsAdmin = (use) => use(client);
  return { said, client, admin };
}
const opened = (secret: Uint8Array, sealed: string) => new TextDecoder().decode(openSealed(secret, Buffer.from(sealed, "base64"))!);
const lines = (list: Checklist) => list.items.map((i) => `${i.state} ${i.title}: ${i.detail}`);

test("OpenAI's, Google's and Grok Build's keys are saved from the terminal, sealed to each machine, and tested", async () => {
  for (const [company, set, tested] of [
    ["openai", "openai_key_set", "openai_key_test"],
    ["google", "gemini_key_set", "gemini_key_test"],
    ["xai", "xai_key_set", "xai_key_test"],
  ] as const) {
    const hub = standIn({ [set]: () => ({}), [tested]: () => ({ test: { ok: true } }) });
    const list = new Checklist();
    const ui = new Typed({ "": " made-up-key\n" });
    expect(await companyKey(ui, list, hub.client, hub.admin, company)).toBe(true);
    expect(hub.said.map((c) => c.tool)).toEqual([set, tested]);
    const sealed = hub.said[0]!.input.sealed as { machineId: string; sealed: string }[];
    expect(sealed.map((x) => x.machineId)).toEqual(["devbox", "hosted"]);
    expect(opened(secretA, sealed[0]!.sealed)).toBe("made-up-key");
    expect(JSON.stringify(hub.said)).not.toContain("made-up-key");
    expect(lines(list).at(-1)).toContain("and it works");
  }
});

test("a key its company refuses is said so, never as connected", async () => {
  const hub = standIn({ openai_key_set: () => ({}), openai_key_test: () => ({ test: { ok: false, error: "OpenAI refused the key." } }) });
  const list = new Checklist();
  expect(await companyKey(new Typed({ "": "made-up-key" }), list, hub.client, hub.admin, "openai")).toBe(false);
  expect(lines(list).at(-1)).toContain("doesn't work: OpenAI refused the key");
});

test("a sign-in with ChatGPT takes the address the browser ends on, and Grok Build's is waited for", async () => {
  const chatgpt = standIn({ model_signin: (i) => (i.code === undefined ? { loginUrl: "https://auth.example/start" } : { signedIn: "Plus" }) });
  const address = "http://localhost:1455/auth/callback?code=made-up&state=x";
  expect(await companySignIn(new Typed({ "Address your browser ended on": address }), new Checklist(), chatgpt.admin, "openai")).toBe(true);
  expect(chatgpt.said.map((c) => c.input)).toEqual([{ provider: "openai" }, { provider: "openai", code: address }]);

  let asked = 0;
  const grok = standIn({ model_signin: (i) => (i.code === "finish" && ++asked > 2 ? { signedIn: "Grok Build" } : { loginUrl: "https://auth.example/grok" }) });
  expect(await companySignIn(new Typed({}), new Checklist(), grok.admin, "xai", 1)).toBe(true);
  expect(new Set(grok.said.map((c) => c.input.attemptId)).size).toBe(1);
  expect(grok.said.map((c) => c.input.code)).toEqual([undefined, "finish", "finish", "finish"]);
});

test("an own endpoint is tested, added and one of its models switched on; one that lists none takes a typed one", async () => {
  const added = { connection: { id: "c_1", name: "gateway" } };
  const lists = standIn({
    ai_connection_add: () => added,
    ai_connection_models_get: () => ({ models: [{ id: "chat-only", name: "chat-only", tools: false }, { id: "qwen", name: "Qwen" }] }),
    ai_connection_model_set: () => ({}),
  });
  const ui = new Typed({ Address: "http://localhost:11434/v1/", "API key": "", "Model to use": "Qwen", "Context size": "128,000" });
  expect(await ownEndpoint(ui, new Checklist(), lists.client, lists.admin)).toBe(true);
  expect(lists.said).toEqual([
    { tool: "ai_connection_add", input: { name: "localhost", address: "http://localhost:11434/v1" } },
    { tool: "ai_connection_models_get", input: { connectionId: "c_1" } },
    { tool: "ai_connection_model_set", input: { connectionId: "c_1", id: "qwen", enabled: true, context: 128_000 } },
  ]);

  const silent = standIn({ ai_connection_add: (i) => (i.model === undefined ? { needsModel: true } : added) });
  expect(await ownEndpoint(new Typed({ Address: "api.acme.dev/v1", "API key": "made-up-key", "Model ID": "acme-1", "Context size": "64000" }), new Checklist(), silent.client, silent.admin)).toBe(true);
  expect(silent.said.map((c) => [c.input.name, c.input.address, c.input.model])).toEqual([
    ["acme.dev", "https://api.acme.dev/v1", undefined],
    ["acme.dev", "https://api.acme.dev/v1", { id: "acme-1", context: 64_000 }],
  ]);
  expect(opened(secretA, silent.said[1]!.input.sealed[0].sealed)).toBe("made-up-key");

  const wrong = standIn({ ai_connection_add: () => ({ failure: { at: "address", text: "Nothing answers there." } }) });
  const list = new Checklist();
  expect(await ownEndpoint(new Typed({ Address: "http://localhost:1/v1", "API key": "" }), list, wrong.client, wrong.admin)).toBe(false);
  expect(lines(list).at(-1)).toContain("Nothing answers there");
});

test("a try that fails comes back to the choice of provider, and leaves nothing to fix once another works", async () => {
  const hub = standIn({
    ai_connection_add: (i) => (i.address.includes(":1/") ? { failure: { at: "address", text: "Nothing answers there." } } : { connection: { id: "c_1", name: "gateway" } }),
    ai_connection_models_get: () => ({ models: [{ id: "qwen", name: "Qwen", context: 64_000 }] }),
    ai_connection_model_set: () => ({}),
    setup_test: () => ({ step: { id: "claude", title: "Connect a model", status: "done", said: "a model is on" } }),
  });
  const ui = new Typed({
    "Connect a model": ["Your own endpoint", "Your own endpoint"],
    Address: ["http://localhost:1/v1", "http://localhost:11434/v1"],
    "API key": "",
    "Model to use": "Qwen",
  });
  const list = new Checklist();
  expect(await walk({ home: "/nowhere" } as Parameters<typeof walk>[0], ui, list, hub.client, { id: "claude", status: "todo" }, hub.admin)).toBe("done");
  expect(lines(list)[0]).toContain("Nothing answers there");
  expect(list.needsYou()).toEqual([]);
});
