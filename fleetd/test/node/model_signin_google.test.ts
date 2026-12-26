// A person's Google sign-in on the node (node/actions/model_signin.ts), against the stand-in agy (./fake-agy.ts).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySignin, modelSignin, personDir } from "../../src/node/actions/model_signin.ts";

const home = mkdtempSync(join(tmpdir(), "model-signin-google-"));
const bin = join(home, "agy");
writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-agy.ts")}' "$@"\n`);
chmodSync(bin, 0o755);
process.env.FLEETD_AGY_BIN = bin;
afterAll(async () => {
  await applySignin(home, "google", "p_aaaaaaaa", undefined, undefined);
  delete process.env.FLEETD_AGY_BIN;
  rmSync(home, { recursive: true, force: true });
});

test("signing in with Google again starts a new sign-in over the one kept, so the person can sign in again or switch accounts", async () => {
  const dir = personDir(home, "google", "p_aaaaaaaa");
  const kept = join(dir, "antigravity-cli", "antigravity-oauth-token");
  mkdirSync(join(kept, ".."), { recursive: true, mode: 0o700 });
  const token = JSON.stringify({ token: { refresh_token: "kept" } });
  writeFileSync(kept, token, { mode: 0o600 });
  // agy reads it as a working sign-in: authenticate answers its plan.
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", AGY_SIGNIN: kept };
  const out = await modelSignin(home, env, "google", "p_aaaaaaaa", undefined);
  expect(out.loginUrl).toStartWith("https://accounts.google.com/");
  expect(out.signedIn).toBeUndefined();
  // The one kept stays until the new one ends.
  expect(existsSync(kept) && readFileSync(kept, "utf8")).toBe(token);
}, 30_000);
