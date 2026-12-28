// Sign in with Claude: a person's own Claude subscription made on an agent machine, in place of pasting the token
// `claude setup-token` prints. `claude_signin` starts `claude setup-token` here on a terminal of its own (Logins) and
// answers the page the person signs in at on their own device; with `code`, it types the code that page shows, takes the
// long-lived token it prints and keeps it as the person's subscription (accounts.ts), as one sealed here would be. The
// hub then spreads it to the other machines (hub/claude_accounts/spread.ts). fleetd's computers do the same in a box of
// their own (fleetd cloud's hosted/claude_login.ts); here a throwaway CLAUDE_CONFIG_DIR keeps the login away from the
// machine's own `claude login`. The token never leaves the machine in the clear, and no answer or error repeats it.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { mkdirPrivate } from "../config.ts";
import { Logins } from "../runner/login.ts";
import { CSI } from "../runner/sign_in_url.ts";
import type { Env } from "../util.ts";
import { ACCOUNT_CLEARS, saveSubscription } from "./accounts.ts";
import { invalid } from "./refusal.ts";

const DIR = "claude-signin";
/** A person's id for their first account, or the full id of another of theirs (`<person id>.<32 hex>`). */
const PERSON = /^p_[a-z2-7]{8}(\.[0-9a-f]{32})?$/;
/** The token `claude setup-token` prints, on a line of its own (the terminal is 2000 columns wide). */
const TOKEN = /sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,}/;
const TOKEN_MAX = 512;
/** Any token-like word, hidden from what an error says. */
const TOKEN_LIKE = /sk-ant-[A-Za-z0-9_-]+/g;
const AGAIN = "press Sign in with Claude again";

/** One waiting sign-in per person, with the folder it runs in. */
const waiting = new Map<string, { login: Logins; dir: string }>();

/** The token in what `claude setup-token` printed, if any. */
export function tokenIn(output: string): string | undefined {
  const token = output.replace(CSI, "").match(TOKEN)?.[0];
  return token !== undefined && token.length <= TOKEN_MAX ? token : undefined;
}

const hidden = (text: string) => text.replace(TOKEN_LIKE, "sk-ant-…");

/** Ends the person's waiting sign-in: with `login`, only while it is that one. */
function done(personId: string, login?: Logins): void {
  const w = waiting.get(personId);
  if (login !== undefined && w?.login !== login) return;
  waiting.delete(personId);
  if (!w) return;
  w.login.end();
  rmSync(w.dir, { recursive: true, force: true });
}

/**
 * `claude_signin`: without `code`, a new sign-in started in the program `claude` answers (any waiting one ends) and the
 * page to sign in at; with `code`, that sign-in finished and the subscription's fingerprint. A code copied in part
 * leaves the sign-in waiting for another; a whole one Claude refuses ends it.
 */
export async function claudeSignin(
  home: string,
  env: Env,
  claude: () => Promise<string>,
  personId: string,
  code: string | undefined,
): Promise<{ loginUrl?: string; fingerprint?: string }> {
  if (!PERSON.test(personId)) throw invalid(`${personId} is no person's id`);
  if (code === undefined) {
    done(personId);
    const dir = join(home, DIR, personId);
    rmSync(dir, { recursive: true, force: true });
    mkdirPrivate(dir);
    const login = new Logins();
    waiting.set(personId, { login, dir });
    const runEnv: Env = { ...env, CLAUDE_CONFIG_DIR: dir, DISABLE_AUTOUPDATER: "1" };
    for (const name of ACCOUNT_CLEARS) delete runEnv[name];
    try {
      const bin = await claude();
      // Claude Code may have been installed meanwhile, and another sign-in started, in this one's folder.
      if (waiting.get(personId)?.login !== login) throw new Error("a newer sign-in took this one's place");
      return { loginUrl: await login.start([bin, "setup-token"], runEnv) };
    } catch (error) {
      done(personId, login);
      throw new Error(hidden((error as Error).message));
    }
  }
  const w = waiting.get(personId);
  if (!w) throw new Error(`no Claude sign-in is waiting on this machine any more: ${AGAIN}`);
  let output = "";
  try {
    await w.login.finish(code, (text) => (output = text));
  } catch (error) {
    if (!w.login.waiting) done(personId);
    throw new Error(hidden((error as Error).message));
  }
  done(personId);
  const token = tokenIn(output);
  output = "";
  if (token === undefined) throw new Error(`claude setup-token ended without a token: ${AGAIN}`);
  return { fingerprint: await saveSubscription(home, personId, token) };
}
