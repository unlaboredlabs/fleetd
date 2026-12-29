// Sign in with Claude on the node (node/actions/claude_signin.ts), against the stand-in `claude setup-token`
// (./fake-claude-setup-token.ts): the page to sign in at, a refused code, then the token kept as the person's
// subscription, never shown.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSignin } from "../../src/node/actions/claude_signin.ts";
import { fingerprintOf } from "../../src/node/secrets/files.ts";

const home = mkdtempSync(join(tmpdir(), "claude-signin-"));
const bin = join(home, "claude");
writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-claude-setup-token.ts")}' "$@"\n`);
chmodSync(bin, 0o755);
const at = async () => bin;
const TOKEN = `sk-ant-oat01-${"Ab3_-".repeat(20)}`;
// The machine's own account, which the sign-in must neither use nor touch.
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "machine-token", ANTHROPIC_API_KEY: "machine-key" };
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("a person signs in with Claude: the page, a refused code, then the token kept as their subscription and never shown", async () => {
  const started = await claudeSignin(home, env, at, "p_aaaaaaaa", undefined);
  expect(started).toEqual({ loginUrl: "https://claude.ai/oauth/authorize?code=true&client_id=x&state=s" });
  // It ran in a folder of its own, without the machine's account.
  const dir = join(home, "claude-signin", "p_aaaaaaaa");
  expect(JSON.parse(readFileSync(join(dir, "ran.json"), "utf8"))).toEqual({ oauth: null, key: null });

  const refused = claudeSignin(home, env, at, "p_aaaaaaaa", "old-code");
  await expect(refused).rejects.toThrow(/That isn't Claude's full code/);
  // Still waiting for another code.
  const done = await claudeSignin(home, env, at, "p_aaaaaaaa", "good-code");
  expect(done).toEqual({ fingerprint: fingerprintOf(TOKEN) });
  expect(JSON.stringify(done)).not.toContain("sk-ant");
  expect(JSON.parse(readFileSync(join(home, "claude-accounts", "p_aaaaaaaa.json"), "utf8"))).toEqual({ value: TOKEN });
  expect(existsSync(dir)).toBe(false);

  // Nothing waits any more.
  await expect(claudeSignin(home, env, at, "p_aaaaaaaa", "good-code")).rejects.toThrow("no Claude sign-in is waiting on this machine any more");
  await expect(claudeSignin(home, env, at, "nobody", undefined)).rejects.toThrow("nobody is no person's id");
}, 30_000);

test("a code copied in part is refused at once and can be pasted again; a whole wrong one ends the sign-in at once", async () => {
  await claudeSignin(home, env, at, "p_cccccccc", undefined);
  const started = Date.now();
  for (const part of ["half-code", "lo"])
    await expect(claudeSignin(home, env, at, "p_cccccccc", part)).rejects.toThrow("That isn't Claude's full code. Copy all of it, including the # in the middle.");
  // Claude goes on only with a new page, so this one takes no other code.
  const wrong = await claudeSignin(home, env, at, "p_cccccccc", "wrong-code#state").catch((e: Error) => e.message);
  expect(wrong).toBe("claude setup-token failed: Claude didn't accept that code. It may be incomplete, expired or used already: start the sign-in again to get a new one.");
  expect(Date.now() - started).toBeLessThan(5000);
  await expect(claudeSignin(home, env, at, "p_cccccccc", "good-code")).rejects.toThrow("no Claude sign-in is waiting on this machine any more");
  expect(existsSync(join(home, "claude-signin", "p_cccccccc"))).toBe(false);

  await claudeSignin(home, env, at, "p_cccccccc", undefined);
  expect(await claudeSignin(home, env, at, "p_cccccccc", "good-code")).toEqual({ fingerprint: fingerprintOf(TOKEN) });
}, 30_000);

test("a sign-in started again while Claude Code installs runs once: the newer one, whose code is taken", async () => {
  const installed = Promise.withResolvers<string>();
  let started = 0;
  const counted = join(home, "counted");
  writeFileSync(counted, `#!/bin/sh\necho x >> '${join(home, "starts")}'\nexec '${bin}' "$@"\n`);
  chmodSync(counted, 0o755);
  const slow = () => (started++, installed.promise);
  const first = claudeSignin(home, env, slow, "p_bbbbbbbb", undefined);
  const second = claudeSignin(home, env, slow, "p_bbbbbbbb", undefined);
  installed.resolve(counted);
  await expect(first).rejects.toThrow("a newer sign-in took this one's place");
  expect(await second).toHaveProperty("loginUrl");
  expect(started).toBe(2);
  expect(readFileSync(join(home, "starts"), "utf8")).toBe("x\n");
  expect(await claudeSignin(home, env, at, "p_bbbbbbbb", "good-code")).toEqual({ fingerprint: fingerprintOf(TOKEN) });
}, 30_000);
