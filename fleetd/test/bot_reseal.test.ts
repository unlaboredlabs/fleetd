// `bot_secrets_reseal` (src/node/actions/bot_reseal.ts): a bot's agent goes to fleetd's computers, and the workspace
// asks the bot's machine for the secrets only it holds, sealed to the hosted box's key: a variable saved on the
// machine before the vault, and a key typed into the app for one of its MCP servers. The box opens each with its own
// key and takes it exactly as the machine holds it; nothing is sealed for a name the machine doesn't hold or a key of
// another bot's, and no value reaches a log or an error.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type CallContext, nodeCall } from "../src/node/actions/calls.ts";
import { applySecrets } from "../src/node/actions/mcp.ts";
import { CallRefusal } from "../src/node/actions/refusal.ts";
import { loadOrCreateBoxKey } from "../src/node/identity.ts";
import { applyProjectEnv } from "../src/node/secrets/env.ts";
import { fingerprintOf } from "../src/node/secrets/files.ts";
import type { SessionCall, SessionOutput } from "../src/shared/sessions.ts";

const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-bot-reseal-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const LEGACY = "planted-legacy-var-7f3a";
const PLAIN = "eu-west-1";
const MCP_KEY = "planted-mcp-key-91bc";
const GLOBAL_KEY = "planted-global-key-44de";
const OTHER_KEY = "planted-other-bot-key-0d0d";

let n = 0;
let home: string;
let logs: string[];
let spies: { mockRestore(): void }[];
const machine = () => loadOrCreateBoxKey(home);
/** The hosted box: a key of its own, which the machine never holds. */
const box = () => loadOrCreateBoxKey(join(home, "box"));

beforeEach(() => {
  home = join(tmp, `m${++n}`);
  logs = [];
  const keep = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  spies = [spyOn(console, "log").mockImplementation(keep), spyOn(console, "warn").mockImplementation(keep), spyOn(console, "error").mockImplementation(keep)];
  const key = machine();
  const sealed = (v: string) => Buffer.from(key.seal(Buffer.from(v))).toString("base64");
  // Saved on this machine before the vault: sealed to its own key at rest.
  applyProjectEnv(home, "p1", [{ name: "LEGACY_TOKEN", sealed: sealed(LEGACY) }, { name: "REGION", value: PLAIN }], [], key);
  // Keys typed into the app for MCP servers: the bot's own, a workspace-wide one, and another bot's.
  applySecrets(home, { kind: "project", projectId: "p1" }, "docs", [{ field: "header", name: "Authorization", sealed: sealed(MCP_KEY) }], [], key);
  applySecrets(home, { kind: "global" }, "search", [{ field: "env", name: "SEARCH_KEY", sealed: sealed(GLOBAL_KEY) }], [], key);
  applySecrets(home, { kind: "project", projectId: "p2" }, "billing", [{ field: "header", name: "Authorization", sealed: sealed(OTHER_KEY) }], [], key);
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
});

const ctx = (): CallContext => ({
  home,
  boxKey: machine(),
  claudeBin: "claude",
  projectRoot: (id) => {
    if (id === "p1" || id === "p2") return join(home, "work", id);
    throw new CallRefusal("not_found", `no bot ${id} on this machine`);
  },
  sessionCwd: () => undefined,
  runnerEnv: () => ({}),
  send: () => {},
});

type Ask = Omit<Extract<SessionCall, { op: "bot_secrets_reseal" }>, "op" | "to" | "deliveryId"> & { to?: string; deliveryId?: string };
const reseal = (ask: Ask) =>
  nodeCall(ctx(), { op: "bot_secrets_reseal", deliveryId: "reseal:p1:ab12cd34", to: box().publicKey(), ...ask } as Extract<SessionCall, { op: "bot_secrets_reseal" }>);
const resealed = (out: SessionOutput) => {
  if (out?.kind !== "bot_secrets_resealed") throw new Error(`answered ${JSON.stringify(out)}`);
  return out;
};
const opened = (sealed: string) => {
  const plain = box().open(Buffer.from(sealed, "base64"));
  if (!plain) throw new Error("not sealed to the box's key");
  return Buffer.from(plain).toString("utf8");
};
const refusal = async (ask: Ask) => {
  try {
    const out = await reseal(ask);
    throw new Error(`answered ${JSON.stringify(out)}`);
  } catch (error) {
    if (!(error instanceof CallRefusal)) throw error;
    return { code: error.code, message: error.message };
  }
};
/** No value, plain or as the machine's base64, in anything logged. */
const noValueLogged = () => {
  for (const v of [LEGACY, PLAIN, MCP_KEY, GLOBAL_KEY, OTHER_KEY]) {
    expect(logs.join("\n")).not.toContain(v);
    expect(logs.join("\n")).not.toContain(Buffer.from(v).toString("base64"));
  }
};

test("a variable saved on the machine before the vault reaches the box sealed to the box's key, kind kept", async () => {
  const out = resealed(await reseal({ projectId: "p1", env: ["LEGACY_TOKEN", "REGION"] }));
  expect(out.deliveryId).toBe("reseal:p1:ab12cd34");
  expect(out.env.map((e) => [e.name, e.kind, opened(e.sealed), e.fingerprint])).toEqual([
    ["LEGACY_TOKEN", "secret", LEGACY, fingerprintOf(LEGACY)],
    ["REGION", "plain", PLAIN, fingerprintOf(PLAIN)],
  ]);
  expect(out.mcp).toEqual([]);
  // Sealed to the box, not to the machine: the machine's own key can't open it.
  expect(machine().open(Buffer.from(out.env[0]!.sealed, "base64"))).toBeNull();
  noValueLogged();
});

test("a key typed into the app for the bot's MCP server, and a workspace-wide server's, reach the box sealed to its key", async () => {
  const out = resealed(
    await reseal({
      projectId: "p1",
      mcp: [
        { scope: { kind: "project", projectId: "p1" }, server: "docs", field: "header", name: "Authorization" },
        { scope: { kind: "global" }, server: "search", field: "env", name: "SEARCH_KEY" },
      ],
    }),
  );
  expect(out.mcp.map((m) => [m.scope, m.server, m.field, m.name, opened(m.sealed), m.fingerprint])).toEqual([
    [{ kind: "project", projectId: "p1" }, "docs", "header", "Authorization", MCP_KEY, fingerprintOf(MCP_KEY)],
    [{ kind: "global" }, "search", "env", "SEARCH_KEY", GLOBAL_KEY, fingerprintOf(GLOBAL_KEY)],
  ]);
  expect(out.env).toEqual([]);
  noValueLogged();
});

test("each reseal is logged by name: the delivery, the bot, each item and the box key's fingerprint, never a value", async () => {
  resealed(await reseal({ projectId: "p1", env: ["LEGACY_TOKEN"], mcp: [{ scope: { kind: "project", projectId: "p1" }, server: "docs", field: "header", name: "Authorization" }] }));
  const line = logs.find((l) => l.includes("reseal:p1:ab12cd34"));
  expect(line).toBeDefined();
  expect(line).toContain('"projectId":"p1"');
  expect(line).toContain("env/LEGACY_TOKEN");
  expect(line).toContain("mcp/project/docs/header/Authorization");
  expect(line).toContain(fingerprintOf(Buffer.from(box().publicKey(), "base64")));
  noValueLogged();
});

test("run twice, the same delivery gives the same values and fingerprints", async () => {
  const ask: Ask = { projectId: "p1", env: ["LEGACY_TOKEN"] };
  const [a, b] = [resealed(await reseal(ask)), resealed(await reseal(ask))];
  expect(a.env.map((e) => [e.name, opened(e.sealed), e.fingerprint])).toEqual(b.env.map((e) => [e.name, opened(e.sealed), e.fingerprint]));
});

test("a name the machine doesn't hold refuses the whole call, naming it, and seals nothing", async () => {
  const r = await refusal({ projectId: "p1", env: ["LEGACY_TOKEN", "NOT_SAVED"], mcp: [{ scope: { kind: "project", projectId: "p1" }, server: "docs", field: "header", name: "X-Missing" }] });
  expect(r.code).toBe("not_found");
  expect(r.message).toContain("variable NOT_SAVED");
  expect(r.message).toContain("docs's header X-Missing");
  expect(r.message).not.toContain(LEGACY);
  expect(logs.some((l) => l.includes("sealed a bot's saved keys"))).toBe(false);
  noValueLogged();
});

test("another bot's MCP key is refused, even named under this bot, and so is a bot this machine doesn't have", async () => {
  const other = await refusal({ projectId: "p1", mcp: [{ scope: { kind: "project", projectId: "p2" }, server: "billing", field: "header", name: "Authorization" }] });
  expect(other.code).toBe("invalid");
  expect(other.message).toContain("belongs to another bot");
  // Asked as this bot's own server, the other bot's key isn't there.
  const asOwn = await refusal({ projectId: "p1", mcp: [{ scope: { kind: "project", projectId: "p1" }, server: "billing", field: "header", name: "Authorization" }] });
  expect(asOwn.code).toBe("not_found");
  // p2's variables are p2's: p1 holds none of that name.
  expect((await refusal({ projectId: "p2", env: ["LEGACY_TOKEN"] })).code).toBe("not_found");
  expect((await refusal({ projectId: "p9", env: ["LEGACY_TOKEN"] })).code).toBe("not_found");
  noValueLogged();
});

test("a box key that isn't 32 bytes, a bad delivery id or an empty ask is refused", async () => {
  expect((await refusal({ projectId: "p1", env: ["LEGACY_TOKEN"], to: Buffer.alloc(16).toString("base64") })).message).toContain("32 bytes");
  expect((await refusal({ projectId: "p1", env: ["LEGACY_TOKEN"], deliveryId: 'x" y' })).code).toBe("invalid");
  expect((await refusal({ projectId: "p1" })).code).toBe("invalid");
  noValueLogged();
});
