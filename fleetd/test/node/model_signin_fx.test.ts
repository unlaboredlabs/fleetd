// A person's ChatGPT sign-in on the node (node/actions/model_signin.ts), against the stand-in fx (./fake-fx.ts).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySignin, modelSignin, personDir } from "../../src/node/actions/model_signin.ts";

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
