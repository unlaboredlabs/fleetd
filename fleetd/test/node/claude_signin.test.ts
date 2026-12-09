// Sign in with Claude on the node (node/actions/claude_signin.ts), against the stand-in `claude setup-token`
// (./fake-claude-setup-token.ts): the page to sign in at, a refused code, then the token kept as the person's
// subscription, never shown.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSignin, tokenIn } from "../../src/node/actions/claude_signin.ts";
import { fingerprintOf } from "../../src/node/secrets/files.ts";

const home = mkdtempSync(join(tmpdir(), "claude-signin-"));
const bin = join(home, "claude");
writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-claude-setup-token.ts")}' "$@"\n`);
chmodSync(bin, 0o755);
const TOKEN = `sk-ant-oat01-${"Ab3_-".repeat(20)}`;
// The machine's own account, which the sign-in must neither use nor touch.
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "machine-token", ANTHROPIC_API_KEY: "machine-key" };
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("a person signs in with Claude: the page, a refused code, then the token kept as their subscription and never shown", async () => {
  const started = await claudeSignin(home, env, bin, "p_aaaaaaaa", undefined);
  expect(started).toEqual({ loginUrl: "https://claude.ai/oauth/authorize?code=true&client_id=x&state=s" });
  // It ran in a folder of its own, without the machine's account.
  const dir = join(home, "claude-signin", "p_aaaaaaaa");
  expect(JSON.parse(readFileSync(join(dir, "ran.json"), "utf8"))).toEqual({ oauth: null, key: null });

  const refused = claudeSignin(home, env, bin, "p_aaaaaaaa", "bad-code");
  await expect(refused).rejects.toThrow(/Invalid code/);
  // Still waiting for another code.
  const done = await claudeSignin(home, env, bin, "p_aaaaaaaa", "good-code");
  expect(done).toEqual({ fingerprint: fingerprintOf(TOKEN) });
  expect(JSON.stringify(done)).not.toContain("sk-ant");
  expect(JSON.parse(readFileSync(join(home, "claude-accounts", "p_aaaaaaaa.json"), "utf8"))).toEqual({ value: TOKEN });
  expect(existsSync(dir)).toBe(false);

  // Nothing waits any more.
  await expect(claudeSignin(home, env, bin, "p_aaaaaaaa", "good-code")).rejects.toThrow("no Claude sign-in is waiting on this machine any more");
  await expect(claudeSignin(home, env, bin, "nobody", undefined)).rejects.toThrow("nobody is no person's id");
}, 30_000);

test("the token is read from what claude setup-token printed, through its colours, and nothing longer than a token", () => {
  expect(tokenIn(`Your OAuth token:\r\n\x1b[1m${TOKEN}\x1b[22m\r\nStore this token securely.`)).toBe(TOKEN);
  expect(tokenIn("Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>")).toBeUndefined();
  expect(tokenIn(`sk-ant-oat01-${"a".repeat(600)}`)).toBeUndefined();
});
