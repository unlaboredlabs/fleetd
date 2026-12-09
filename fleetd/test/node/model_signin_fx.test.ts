// A person's ChatGPT sign-in on the node (node/actions/model_signin.ts), against the stand-in fx (./fake-fx.ts).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resealTo } from "../../src/node/actions/accounts.ts";
import { applySignin, modelSignin, personDir, renewSignin, resealSignin } from "../../src/node/actions/model_signin.ts";
import { loadOrCreateBoxKey } from "../../src/node/identity.ts";
import { fingerprintOf } from "../../src/node/secrets/files.ts";

const home = mkdtempSync(join(tmpdir(), "model-signin-"));
const bin = join(home, "fx");
writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-fx.ts")}' "$@"\n`);
chmodSync(bin, 0o755);
process.env.FLEETD_FX_BIN = bin;
afterAll(() => {
  applySignin(home, "openai", "p_aaaaaaaa", undefined, undefined);
  delete process.env.FLEETD_FX_BIN;
  rmSync(home, { recursive: true, force: true });
});

test("signing in with ChatGPT again starts a new sign-in over the one kept, which fx keeps even once OpenAI refused its renewal", async () => {
  const dir = personDir(home, "openai", "p_aaaaaaaa");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // What fx leaves behind when OpenAI refused the renewal for good: it reads as a sign-in, long expired.
  writeFileSync(join(dir, "chatgpt-auth.json"), JSON.stringify({ version: 1, access_token: "a.b.c", refresh_token: "spent", expires_at_ms: 1, account_id: "acc-1" }), { mode: 0o600 });
  const out = await modelSignin(home, { PATH: process.env.PATH ?? "/usr/bin:/bin" }, "openai", "p_aaaaaaaa", undefined);
  expect(out.loginUrl).toStartWith("https://auth.openai.com/oauth/authorize");
  expect(out.signedIn).toBeUndefined();
}, 30_000);

// One ChatGPT sign-in on every machine: machine A and machine B, each a node home of its own with its box key.
const chatgpt = (refresh: string, expiresAtMs: number, account = "acc-1") =>
  JSON.stringify({ version: 1, access_token: "a.b.c", refresh_token: refresh, expires_at_ms: expiresAtMs, account_id: account });
const node = (name: string) => {
  const nodeHome = join(home, name);
  mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
  return { home: nodeHome, box: loadOrCreateBoxKey(nodeHome) };
};
const keep = (n: { home: string }, text: string) => {
  const dir = personDir(n.home, "openai", "p_aaaaaaaa");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "chatgpt-auth.json"), text, { mode: 0o600 });
};
const held = (n: { home: string }) => readFileSync(join(personDir(n.home, "openai", "p_aaaaaaaa"), "chatgpt-auth.json"), "utf8");
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

test("the workspace renews a ChatGPT sign-in through one machine, and the others take the renewed one but never an older one", async () => {
  const a = node("a");
  const b = node("b");
  const day = 86_400_000;
  keep(a, chatgpt("r0", Date.now() + 2 * day));
  keep(b, chatgpt("r0", Date.now() + 2 * day));
  // Its fingerprint is its renewal token's: a renewed sign-in is a new one to bring to the others.
  expect(await renewSignin(a.home, env, "openai", "p_aaaaaaaa", false)).toEqual({ fingerprint: fingerprintOf("r0"), expiresAtMs: JSON.parse(held(a)).expires_at_ms });
  expect(await renewSignin(a.home, env, "openai", "p_bbbbbbbb", false)).toEqual({});
  // B renews (A is away): fx renews it in a home of its own, then it replaces B's, and nothing else is left behind.
  const renewed = await renewSignin(b.home, env, "openai", "p_aaaaaaaa", true);
  expect(renewed).toMatchObject({ fingerprint: fingerprintOf("r0'"), renewed: true });
  expect(renewed.expiresAtMs).toBeGreaterThan(Date.now() + 9 * day);
  expect(JSON.parse(held(b))).toMatchObject({ refresh_token: "r0'", account_id: "acc-1" });
  expect(readdirSync(join(b.home, "model-accounts", "openai"))).toEqual(["p_aaaaaaaa"]);
  // A comes back: it takes B's renewed one over its own, whose renewal token B spent.
  const sealedToA = resealSignin(b.home, "openai", "p_aaaaaaaa", a.box.publicKey())!;
  expect(applySignin(a.home, "openai", "p_aaaaaaaa", sealedToA, a.box)).toBe(fingerprintOf("r0'"));
  expect(JSON.parse(held(a)).refresh_token).toBe("r0'");
  // An older copy brought to a machine holding a newer one leaves the newer.
  const old = resealTo(chatgpt("r0", Date.now() + 2 * day), a.box.publicKey(), "it")!;
  expect(applySignin(a.home, "openai", "p_aaaaaaaa", old, a.box)).toBe(fingerprintOf("r0'"));
  expect(JSON.parse(held(a)).refresh_token).toBe("r0'");
  // A new sign-in (another account) replaces it, whenever it ends.
  const other = resealTo(chatgpt("s0", Date.now() + day, "acc-2"), a.box.publicKey(), "it")!;
  expect(applySignin(a.home, "openai", "p_aaaaaaaa", other, a.box)).toBe(fingerprintOf("s0"));
});

test("a renewal OpenAI refuses leaves the sign-in as it was and says fx's words", async () => {
  const c = node("c");
  keep(c, chatgpt("r9", Date.now() + 3_600_000));
  await expect(renewSignin(c.home, { ...env, FX_RENEW_REFUSED: "1" }, "openai", "p_aaaaaaaa", true)).rejects.toThrow(
    "fx didn't renew p_aaaaaaaa's ChatGPT sign-in: fx models: Credential refresh is temporarily unavailable",
  );
  expect(JSON.parse(held(c)).refresh_token).toBe("r9");
  await expect(renewSignin(c.home, env, "google", "p_aaaaaaaa", true)).rejects.toThrow("only a ChatGPT sign-in");
});
