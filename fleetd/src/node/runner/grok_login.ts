import { GROK_SETTINGS } from "../../shared/settings_path.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFresh } from "../secrets/files.ts";
import type { Env } from "../util.ts";
import { ensure } from "./grok_install.ts";
import { loginArgs, loginEnv, renewArgs, SIGNIN_FILE, signinText, signInUrl } from "./grok_spec.ts";

export async function renewGrok(dir: string, env: Env, text: string): Promise<string> {
  const binary = await ensure();
  const home = mkdtempSync(join(dir, "renew-"));
  try {
    const file = join(home, SIGNIN_FILE);
    await writeFresh(file, text);
    const proc = Bun.spawn([binary, ...renewArgs()], {
      cwd: home, env: loginEnv(env, home), stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 45_000,
    });
    await proc.exited;
    const renewed = signinText(readFileSync(file, "utf8"));
    if (!renewed) throw new Error(`Grok Build couldn't refresh your sign-in. Sign in again in ${GROK_SETTINGS}.`);
    return renewed;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

type Attempt = { cancel: () => void; loginUrl?: string; text?: string; ended?: true };
const pending = new Map<string, Attempt>();

export function cancelGrok(dir: string): void {
  pending.get(dir)?.cancel();
}

export async function grokLogin(dir: string, env: Env, code?: string): Promise<{ loginUrl: string } | { text: string }> {
  if (code !== undefined) {
    const attempt = pending.get(dir);
    if (code !== "finish" || !attempt?.loginUrl) throw new Error(`No Grok sign-in is waiting. Start again in ${GROK_SETTINGS}.`);
    if (!attempt.ended) return { loginUrl: attempt.loginUrl };
    attempt.cancel();
    if (!attempt.text) throw new Error(`Grok Build didn't finish signing in. Start again in ${GROK_SETTINGS}.`);
    return { text: attempt.text };
  }
  cancelGrok(dir);
  const controller = new AbortController();
  const attempt: Attempt = {
    cancel: () => {
      clearTimeout(expiry);
      controller.abort();
      if (pending.get(dir) === attempt) pending.delete(dir);
    },
  };
  const expiry = setTimeout(attempt.cancel, 600_000);
  pending.set(dir, attempt);
  try {
    const binary = await ensure();
    controller.signal.throwIfAborted();
    const home = mkdtempSync(join(dir, "login-"));
    const cleanup = () => rmSync(home, { recursive: true, force: true });
    try {
      const proc = Bun.spawn([binary, ...loginArgs()], {
        cwd: home, env: loginEnv(env, home), stdin: "ignore", stdout: "ignore", stderr: "pipe", signal: controller.signal,
      });
      void proc.exited.then((status) => {
        try {
          if (status !== 0 || controller.signal.aborted) return;
          const text = signinText(readFileSync(join(home, SIGNIN_FILE), "utf8"));
          if (text) attempt.text = text;
        } catch {} finally {
          attempt.ended = true;
          cleanup();
        }
      });
      const timeout = setTimeout(attempt.cancel, 30_000);
      try {
        let output = "";
        const decoder = new TextDecoder();
        const reader = proc.stderr.getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          output += decoder.decode(chunk.value, { stream: true });
          const loginUrl = signInUrl(output);
          if (loginUrl) {
            attempt.loginUrl = loginUrl;
            reader.releaseLock();
            void proc.stderr.pipeTo(new WritableStream()).catch(() => {});
            return { loginUrl };
          }
          if (output.length > 65_536) break;
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      cleanup();
      throw error;
    }
  } catch {}
  if (pending.get(dir) === attempt) attempt.cancel();
  throw new Error(`Grok Build didn't provide a sign-in link. Try again in ${GROK_SETTINGS}.`);
}
