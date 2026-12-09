// One ChatGPT sign-in on every machine, against the real fx (skipped where none is installed) and a stand-in for
// OpenAI's sign-in and ChatGPT (fx's own FX_TEST_* addresses). A renewal token works once there, as at OpenAI: a
// second use is refused as `refresh_token_reused`. What it shows: the workspace's renewal through `fx models` spends
// the token once; a machine away past the sign-in's end takes the renewed copy when it is back and runs on it without
// renewing its own, spent one; and fx already running takes a copy renewed under it rather than renewing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySignin, personDir, renewSignin, resealSignin } from "../../src/node/actions/model_signin.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { fxBinary, version, versionOk } from "../../src/node/runner/fx.ts";

// fx on PATH or where fx installs, never a stand-in another test file named.
const real = process.env.FLEETD_FX_BIN ? undefined : [fxBinary()].find((b) => existsSync(b));
const runs = real !== undefined && versionOk((await version(real)) ?? "");
const root = mkdtempSync(join(tmpdir(), "chatgpt-renewal-"));
const PERSON = "p_aaaaaaaa";

/** A token whose middle part names the renewal it came from, as the stand-in reads it back. */
const token = (n: number, exp: number) => `x.${Buffer.from(JSON.stringify({ n, exp: Math.floor(exp / 1000), "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "acct-1" } })).toString("base64url")}.y`;
const signin = (n: number, exp: number) =>
  JSON.stringify({ version: 1, access_token: token(n, exp), refresh_token: `r${n}`, id_token: token(n, exp), account_id: "acct-1", expires_at_ms: exp });

/** What the stand-in saw: each renewal's token, and the access token each model call came with. */
const seen = { renewals: [] as string[], calls: [] as number[] };
const used = new Set<string>();
let issued = 0;
/** A model call with this access token waits for `release`, then is refused as an expired one is. */
let hold: { n: number; arrived: () => void; release: Promise<void> } | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let fxEnv: Record<string, string> = {};

beforeAll(() => {
  if (!runs) return;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/oauth/token") {
        const refresh = (JSON.parse(await req.text()) as { refresh_token: string }).refresh_token;
        seen.renewals.push(refresh);
        if (used.has(refresh)) return Response.json({ error: "invalid_grant", error_description: "refresh_token_reused" }, { status: 401 });
        used.add(refresh);
        issued = Math.max(issued, Number(refresh.slice(1))) + 1;
        const exp = Date.now() + 10 * 86_400_000;
        return Response.json({ access_token: token(issued, exp), refresh_token: `r${issued}`, id_token: token(issued, exp), expires_in: 864_000 });
      }
      if (path === "/codex/responses") {
        const n = JSON.parse(Buffer.from((req.headers.get("authorization") ?? "").split(".")[1] ?? "", "base64url").toString() || "{}").n as number;
        seen.calls.push(n);
        if (hold && hold.n === n) {
          hold.arrived();
          await hold.release;
          return new Response("{}", { status: 401 });
        }
        const done = { id: "resp_1", object: "response", status: "completed", model: "gpt-5", output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
        const event = (o: { type: string }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
        return new Response(event({ type: "response.created", response: { ...done, status: "in_progress", output: [] } } as never) + event({ type: "response.completed", response: done } as never), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("{}", { status: 404 });
    },
  });
  const at = `http://127.0.0.1:${server.port}`;
  fxEnv = {
    FX_TEST_CHATGPT_TOKEN_URL: `${at}/oauth/token`,
    FX_TEST_CHATGPT_ORIGIN: at,
    FX_TEST_CHATGPT_ISSUER_URL: at,
    FX_TEST_OPENAI_CODEX_RESPONSES_URL: `${at}/codex/responses`,
    FX_TEST_OPENAI_CODEX_MODELS_URL: `${at}/codex/models`,
  };
  process.env.FLEETD_FX_BIN = real;
});
afterAll(() => {
  server?.stop(true);
  delete process.env.FLEETD_FX_BIN;
  rmSync(root, { recursive: true, force: true });
});

const machine = (name: string) => {
  const home = join(root, name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return { home, box: loadOrCreateBoxKey(home), dir: personDir(home, "openai", PERSON) };
};
const keep = (m: { dir: string }, text: string) => {
  mkdirSync(m.dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(m.dir, "chatgpt-auth.json"), text, { mode: 0o600 });
};
const refreshOf = (m: { dir: string }) => (JSON.parse(readFileSync(join(m.dir, "chatgpt-auth.json"), "utf8")) as { refresh_token: string }).refresh_token;
const env = () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root });
/** One request to fx on the person's sign-in on `m`, as a session runs it (its FX_HOME the person's folder). */
const ask = (m: { dir: string }) =>
  Bun.spawn([real!, "ask", "--model", "gpt-5", "hi"], {
    env: { ...env(), ...fxEnv, FX_HOME: m.dir, FX_PROVIDER: "codex", FX_AUTO_UPGRADE: "0" },
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });

test.skipIf(!runs)("a machine away past the sign-in's end takes the copy another renewed, and never renews its spent one", async () => {
  const a = machine("a");
  const b = machine("b");
  const c = machine("c");
  // A made the sign-in and spread it; A then goes away, and its copy ends while it is.
  const ended = Date.now() - 60_000;
  for (const m of [a, b, c]) keep(m, signin(0, ended));
  // The workspace renews it through B: fx spends r0 once, and B keeps the renewed one.
  const renewed = await renewSignin(b.home, env(), "openai", PERSON, true, fxEnv);
  expect(renewed.renewed).toBe(true);
  expect(seen.renewals).toEqual(["r0"]);
  expect(refreshOf(b)).toBe("r1");
  // A is back and is brought B's: it runs on it, asking OpenAI for no renewal.
  expect(applySignin(a.home, "openai", PERSON, resealSignin(b.home, "openai", PERSON, a.box.publicKey()), a.box)).toBe(renewed.fingerprint);
  const onA = ask(a);
  expect(await onA.exited).toBe(0);
  expect(await new Response(onA.stdout).text()).toBe("ok");
  expect(seen.renewals).toEqual(["r0"]);
  expect(seen.calls.at(-1)).toBe(1);
  // What A would have done with its own copy, as C still holds it: renew with r0, which OpenAI refuses as spent.
  const onC = ask(c);
  expect(await onC.exited).not.toBe(0);
  expect(seen.renewals).toEqual(["r0", "r0"]);
}, 60_000);

test.skipIf(!runs)("fx already running takes the copy renewed under it rather than renew its own", async () => {
  const d = machine("d");
  const e = machine("e");
  keep(d, signin(10, Date.now() + 3_600_000));
  keep(e, signin(10, Date.now() + 3_600_000));
  const before = seen.renewals.length;
  let arrived!: () => void;
  const isHeld = new Promise<void>((r) => (arrived = r));
  let release!: () => void;
  hold = { n: 10, arrived, release: new Promise<void>((r) => (release = r)) };
  // fx on D asks with token 10 and waits; meanwhile the workspace renews through E and brings it to D.
  const onD = ask(d);
  await isHeld;
  await renewSignin(e.home, env(), "openai", PERSON, true, fxEnv);
  applySignin(d.home, "openai", PERSON, resealSignin(e.home, "openai", PERSON, d.box.publicKey()), d.box);
  // Its token is then refused, as an expired one is: fx takes the renewed file and renews nothing.
  release();
  expect(await onD.exited).toBe(0);
  hold = undefined;
  expect(seen.renewals.slice(before)).toEqual(["r10"]);
  expect(seen.calls.at(-1)).toBe(11);
}, 60_000);
