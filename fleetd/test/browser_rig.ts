// A node with a real headless Chrome for the browser's fill tests: the
// node's broker on Playwright's headless shell from PLAYWRIGHT_BROWSERS_PATH (a sandbox box's) or ~/.cache/ms-playwright
// (none: the tests skip), a fake 1Password
// in place of the SDK helper, and a CDP driver that reaches the browser only through the node's proxy, as an agent's
// agent-browser does. Never a real vault or a real card.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launch } from "../src/node/browser/chrome.ts";
import { Broker, start } from "../src/node/browser/index.ts";
import type { Vault, VaultFor } from "../src/node/browser/onepassword.ts";
import { TOKEN_ENV } from "../src/node/browser/onepassword.ts";
import { Masker } from "../src/node/mask.ts";
import { openSealed, publicKeyOf, seal } from "../src/shared/sealed_box_core.ts";
import { capSignins, hasSignins, mergeSignins, parseSignins, type SavedSignins } from "../src/shared/signins.ts";
import { ToolError } from "../src/shared/errors.ts";
import { tempHome } from "./helpers.ts";
import { testNode } from "./node_helpers.ts";

/** Where Playwright's builds may be: the environment's PLAYWRIGHT_BROWSERS_PATH (a sandbox box's), then its default. */
const playwrightDirs = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), ".cache", "ms-playwright")].filter(
  (d): d is string => !!d && d !== "0",
);
/** FLEETD_TEST_CHROME (CI's own Chrome), else Playwright's headless shell. */
export const chrome = process.env.FLEETD_TEST_CHROME || playwrightDirs.map(findChrome).find((c) => c !== undefined);
export const THREAD = "t-fill";

let certificate: { key: string; cert: string } | undefined;
/**
 * A throwaway self-signed certificate for 127.0.0.1 and localhost, made once with openssl, for the test sites'
 * `Bun.serve({ tls })`: a value is typed only over https (credentials.ts `typingRefusal`). The rig's Chrome takes any
 * certificate.
 */
export function testTls(): { key: string; cert: string } {
  if (certificate) return certificate;
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "fleetd-tls-"));
  try {
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    const made = Bun.spawnSync(
      ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"],
      { stderr: "pipe", stdout: "ignore" },
    );
    if (made.exitCode !== 0) throw new Error(`openssl made no test certificate: ${made.stderr.toString()}`);
    certificate = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
    return certificate;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export const TOKEN = "ops_fake-service-account-token-0123456789";

export type Rig = Awaited<ReturnType<typeof rig>>;

/** The node and its broker on a real Chrome, the session's secrets `secrets` (its 1Password token by default). */
export async function rig(secrets: [string, string][] = [[TOKEN_ENV, TOKEN]], config: Record<string, unknown> = {}, binary = chrome) {
  const home = tempHome();
  const t = testNode("devbox", config);
  t.node.area("sessions", () => ({
    maskFor: () => new Masker(),
    sessionCwd: () => "/",
    secretsFor: () => secrets,
    hasProject: () => true,
  }));
  // The hub's answers to a recording's pieces: what it holds after each.
  const answers = new Map<string, (args: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>>();
  t.link.answer = async (op, args) => {
    if (op === "browser_recording_part") return { bytes: Number(args.offset) + Buffer.from(String(args.dataB64), "base64").length };
    const answer = answers.get(op);
    return answer ? answer(args) : {};
  };
  const broker = start(t.node, new Broker(t.node, (kept) => launch(binary!, join(home.dir, "profiles"), true, kept, [
    // The test sites are https on a self-signed certificate (testTls).
    "--ignore-certificate-errors",
  ])));
  const done = async () => {
    await broker.shutdown();
    t.done();
    home.done();
  };
  /** One browser call of the agent's, as agent-mcp sends it: its result, or its error. */
  const call = async (op: string, args: Record<string, unknown> = {}, thread = THREAD): Promise<{ result?: Record<string, unknown>; error?: { code: string; message: string; fix?: string } }> => {
    try {
      return { result: await broker.call(thread, { id: op, cwd: "/", call: { op, ...args } as never }) };
    } catch (e) {
      const err = e as { toJSON?: () => { code: string; message: string; fix?: string }; message: string };
      return { error: err.toJSON ? err.toJSON() : { code: "failed", message: err.message } };
    }
  };
  return { node: t.node, link: t.link, broker, call, answers, done, home: t.node.home };
}

/** A fake 1Password: each reference's value and its item's websites, for the session's token only. */
export function fakeVault(items: Record<string, string>, urls: string[], extra: Partial<Vault> = {}): { vault: Vault; asked: string[]; vaultFor: VaultFor } {
  const asked: string[] = [];
  const vault: Vault = {
    async resolve(reference) {
      asked.push(reference);
      const value = items[reference];
      if (value === undefined) throw new Error(`no item for ${reference}`);
      return { value, urls };
    },
    ...extra,
  };
  return {
    vault,
    asked,
    vaultFor: (token) => {
      if (token !== TOKEN) throw new Error(`not the session's token: ${token}`);
      return vault;
    },
  };
}

/** A CDP client on the node's proxy, as the agent's agent-browser connects. */
export async function driver(url: string) {
  const ws = new WebSocket(url);
  const got: Record<string, unknown>[] = [];
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  let ids = 1000;
  const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, any>> => {
    const id = ids++;
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    for (const end = Date.now() + 15_000; Date.now() < end; ) {
      const answer = got.find((m) => m.id === id);
      if (answer) return answer as Record<string, any>;
      await Bun.sleep(5);
    }
    throw new Error(`no answer to ${method}`);
  };
  const ok = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    const answer = await send(method, params, sessionId);
    if (answer.error) throw new Error(`${method}: ${JSON.stringify(answer.error)}`);
    return answer.result as Record<string, any>;
  };
  /** The page's target, attached flattened: its session for the driver's commands. */
  const page = async () => {
    const { targetInfos } = await ok("Target.getTargets");
    const target = (targetInfos as { targetId: string; type: string }[]).find((t) => t.type === "page")!;
    return (await ok("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId as string;
  };
  /** agent-browser's own read of an expression's value (`get title`, `document.title`). */
  const evaluate = async (session: string, expression: string) => (await ok("Runtime.evaluate", { expression, returnByValue: true }, session)).result?.value;
  /** Waits until `expression` (one of agent-browser's own reads) is `want`, as the page loads. */
  const until = async (session: string, expression: string, want: unknown) => {
    let seen: unknown;
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(50)) {
      try {
        seen = await evaluate(session, expression);
      } catch {
        // A read while Chrome swaps documents: try again.
      }
      if (seen === want) return;
    }
    throw new Error(`${expression} stayed ${JSON.stringify(seen)}, not ${JSON.stringify(want)}`);
  };
  return { ws, got, send, ok, page, evaluate, until, close: () => ws.close() };
}

/** Reads a POST body's form field. */
export function formValue(body: string, key: string): string | undefined {
  const raw = body.split("&").find((kv) => kv.startsWith(`${key}=`));
  return raw === undefined ? undefined : decodeURIComponent(raw.slice(key.length + 1).replace(/\+/g, " "));
}

/** Every form a value could leak in: as typed, encoded, escaped, or reversed by a read that reshapes it. */
export function forms(value: string): string[] {
  const percent = [...Buffer.from(value)]
    .map((b) => (/[A-Za-z0-9\-_.~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : b === 32 ? "+" : `%${b.toString(16).toUpperCase().padStart(2, "0")}`))
    .join("");
  return [
    value,
    Buffer.from(value).toString("base64"),
    Buffer.from(value).toString("base64url"),
    percent,
    JSON.stringify(value).slice(1, -1),
    value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;"),
    [...value].reverse().join(""),
  ];
}

/** The recording's action log, as the hub got it in pieces. */
export function uploaded(link: { calls: { op: string; args: Record<string, unknown> }[] }, sessionId: string, file = "actions"): string {
  return link.calls
    .filter((c) => c.op === "browser_recording_part" && c.args.sessionId === sessionId && c.args.file === file)
    .map((c) => Buffer.from(String(c.args.dataB64), "base64").toString())
    .join("");
}

/** Waits for `fn` to hold. */
export async function eventually(fn: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (fn()) return;
  throw new Error("it never happened");
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/** The workspace's half of a bot's saved browser sign-ins (hub/browser/signins.ts), as a stand-in: its set, its epoch, its box key; every put it took. */
export function signinsWorkspace() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  // `locked`: the vault is, as the real one says it (a held set, a save not taken); `drops`: how many of the next puts
  // lose their answer as a link that drops under them does, after the workspace took them or before.
  const state = { set: undefined as SavedSignins | undefined, epoch: 0, puts: 0, gets: 0, locked: false, drops: 0 };
  return {
    state,
    get(machineKey: string): Record<string, unknown> {
      state.gets += 1;
      const out = { sealTo: b64(publicKeyOf(secret)), epoch: state.epoch };
      if (state.locked) return hasSignins(state.set) ? { ...out, held: "the workspace's vault is locked" } : out;
      if (!hasSignins(state.set)) return out;
      return { ...out, sealed: b64(seal(unb64(machineKey), new TextEncoder().encode(JSON.stringify(state.set)))) };
    },
    put(args: Record<string, unknown>): Record<string, unknown> {
      if (state.drops > 0) {
        state.drops -= 1;
        throw new ToolError("machine_offline", "the link to the fleetd workspace dropped before it answered; the call may or may not have gone through");
      }
      if (args.epoch !== state.epoch) return { saved: false, cookies: 0, stale: true };
      if (state.locked) return { saved: false, cookies: 0 };
      const plain = openSealed(secret, unb64(String(args.sealed)));
      if (!plain) throw new Error("not sealed to the workspace");
      state.puts += 1;
      state.set = capSignins(mergeSignins(state.set, parseSignins(JSON.parse(new TextDecoder().decode(plain))), Date.now()));
      return { saved: true, cookies: state.set.cookies.length };
    },
    forget() {
      state.set = undefined;
      state.epoch += 1;
    },
  };
}

export type SigninsWorkspace = ReturnType<typeof signinsWorkspace>;

/** Points a machine's broker at the workspace's sign-ins. */
export function wireSignins(r: Rig, ws: SigninsWorkspace) {
  r.answers.set("browser_signins_get", () => ws.get(r.broker.boxKey().publicKey()));
  r.answers.set("browser_signins_put", (args) => ws.put(args));
}
