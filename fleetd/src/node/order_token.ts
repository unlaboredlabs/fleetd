// An agent's `git` and `gh` take its order's GitHub token as the node holds it at each call, and ask for one when the
// order has none. An agent launched while GitHub gave the workspace no token for its order holds a placeholder
// (hub/github_app/sessions.ts `waitForToken`), and the hub's sweep tries again only every 5 minutes: an Antigravity
// writer pushed four times on that placeholder over nine minutes, each refused with GitHub's "Invalid username or
// token", until a sweep got a token. Now a call that reaches GitHub on that placeholder first asks the workspace for
// the order's token (`fleetd github-token renew`, the hub's `github_token_renew`, which hands it to the machine before
// it answers) and goes out with it; what is still a placeholder is said plainly. The node writes each token to the
// order's script (secrets/env.ts), which a Claude or Antigravity session's shell sources before each command; Codex can run
// commands without a startup script. The wrappers, first on every order's session's PATH, read the order's script at each call, whatever harness
// runs the command.
//
// On GitCafe and Origin the order's token is `FLEETD_GIT_TOKEN` (shared/git_login.ts). `git` reads it from the order's
// script at each call too, and is given a credential helper bound to the address of the host whose token it is, so it
// is offered there and nowhere else; a token of no known kind is bound nowhere. `gh` has no part in those hosts.
import { join } from "node:path";
import { addressOf, GIT_TOKEN_ENV, helperFor, LOGINS, TOKEN_HOSTS, type TokenHost } from "../shared/git_login.ts";
import { BLOCKED_TOKEN, UNRENEWED_TOKEN } from "../shared/github_placeholders.ts";
import type { Node } from "./api.ts";
import { hubCall, onLocal } from "./browser/node.ts";
import { mirrorNow } from "./place/hosted.ts";
import { writeWrapper } from "./build_slots.ts";
import type { Env } from "./util.ts";
import { AUTOPUSH_TIMEOUT_MS } from "./worktree/autopush.ts";

/** The wrappers' folder: their own, so putting it on a PATH brings no other wrapper. */
export const binDir = (home: string) => join(home, "order-token");

/** The variable naming the order's script (`<node home>/order-env/<project>/<order>.sh`) the wrappers read. */
export const ORDER_SCRIPT_ENV = "FLEETD_ORDER_ENV";

/** The wrappers' mark, their second line: how one fleet's wrapper knows another's, so none runs another as the tool. */
export const MARK = "# fleetd's: an agent's git and gh take its order's GitHub token as it is now.";

/** The programs wrapped: what reaches GitHub with `GH_TOKEN` (git through gh's credential helper). */
export const WRAPPED = ["git", "gh"] as const;

/** git's commands that reach the remote: the only ones a placeholder is worth a word on. */
const GIT_REMOTE = ["push", "fetch", "pull", "clone", "ls-remote"];

const quoted = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/** What the agent reads when its order holds a placeholder GitHub refuses. */
export const UNRENEWED_LINE =
  "fleetd: this order's GitHub token ended or never came, and the workspace couldn't renew it just now, so GitHub refuses " +
  "GH_TOKEN (\"Invalid username or token\"). Keep your work committed locally, go on with what doesn't need GitHub, " +
  "and push again in a few minutes; if it still fails, tell your lead.";
export const BLOCKED_LINE =
  "fleetd: the GitHub connection of the person who started this order was taken back, so GitHub refuses GH_TOKEN. " +
  "Keep your work committed and tell your lead: they connect GitHub again in Settings › Account › GitHub.";

/** Where each host's git answers, when not at its own address: a test's stand-in. */
export type Addresses = Partial<Record<TokenHost, string>>;

/**
 * git's part for GitCafe and Origin: the order's `FLEETD_GIT_TOKEN` as its script holds it now (the script alone says
 * so while it can be read, so a token taken out of it is gone from the next call), and, after git's own config, a
 * helper for the address of the host whose token it is.
 */
function hostToken(addresses: Addresses): string {
  const kinds = TOKEN_HOSTS.map((h) => {
    const address = addresses[h] ?? addressOf(h);
    return `  ${LOGINS[h].prefix}?*) address=${quoted(address)}; helper=${quoted(helperFor(h, address))} ;;`;
  }).join("\n");
  return `if [ -n "$order" ] && [ -r "$order" ]; then
  ${GIT_TOKEN_ENV}=$(unset ${GIT_TOKEN_ENV}; . "$order" >/dev/null 2>&1; printf '%s' "\${${GIT_TOKEN_ENV}:-}")
  [ -n "$${GIT_TOKEN_ENV}" ] || unset ${GIT_TOKEN_ENV}
fi
address=
case "\${${GIT_TOKEN_ENV}:-}" in
${kinds}
esac
if [ -n "$address" ]; then
  export ${GIT_TOKEN_ENV}
  n=\${GIT_CONFIG_COUNT:-0}
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  export "GIT_CONFIG_KEY_$n=credential.$address.helper" "GIT_CONFIG_VALUE_$n="
  n=$((n + 1))
  export "GIT_CONFIG_KEY_$n=credential.$address.helper" "GIT_CONFIG_VALUE_$n=$helper"
  GIT_CONFIG_COUNT=$((n + 1))
  export GIT_CONFIG_COUNT
fi
`;
}

// Give GitHub time to list a new PR. A read or an interrupted call can only delay
// backups until the mark expires. Only the host lookup can stop them for good.
const openingPr = `may_open_pr() {
  [ "\${FLEETD_WRITER:-}" = 1 ] || return 1
  pr=
  for arg do
    case "$arg" in
      api) return 0 ;;
      pr) pr=1 ;;
      create|new) [ -z "$pr" ] || return 0 ;;
    esac
  done
  return 1
}
if may_open_pr "$@"; then
  dir=$(git -C "\${FLEETD_WRITER_CWD:-.}" rev-parse --absolute-git-dir) || exit 1
  touch "$dir/fleetd-pr" || exit 1
  # Sandbox command 10s, reply 15s, lookup 10s, push 20s, plus 10s of margin.
  tries=${Math.ceil(AUTOPUSH_TIMEOUT_MS / 1000) + 10}
  while :; do
    busy=$(find "$dir" -maxdepth 1 -name 'fleetd-pushing-*' -mmin -2 -print 2>/dev/null) || busy=unknown
    [ -n "$busy" ] || break
    if [ "$tries" -eq 0 ]; then
      echo "fleetd: an automatic push is still running. Please try again." >&2
      exit 1
    fi
    sleep 1
    tries=$((tries - 1))
  done
  touch "$dir/fleetd-pr"
  "$real" "$@"
  status=$?
  touch "$dir/fleetd-pr"
  exit "$status"
fi
`;

/** The wrapper for `name` on a node whose home is `home`: the first `name` on PATH after its folder that isn't a
 * fleetd wrapper, run with the order's `GH_TOKEN` as it is now, renewed first through `fleetd` (`exe`, its argv) when
 * it is a placeholder for want of one. After its folder, as any wrapper on a PATH hands on: a stand-in earlier on PATH
 * (a test's `git` that does one thing itself and runs the `git` it found for the rest) that runs this wrapper is not
 * run again by it. Only when nothing follows its folder, or its folder isn't on PATH, the first one anywhere on it. */
export function script(home: string, name: (typeof WRAPPED)[number], exe: string[], addresses: Addresses = {}): string {
  const remote = name === "gh" ? "remote=1" : `remote=\nfor a in "$@"; do\n  case "$a" in ${GIT_REMOTE.join("|")}) remote=1; break ;; esac\ndone`;
  return `#!/bin/sh
${MARK}
skip=${quoted(binDir(home))}
real=
before=
past=
set -f
IFS=:
for d in $PATH; do
  if [ "$d" = "$skip" ]; then
    past=1
    continue
  fi
  [ -f "$d/${name}" ] && [ -x "$d/${name}" ] || continue
  [ "$(head -c 256 "$d/${name}" 2>/dev/null | sed -n '2{p;q;}')" = ${quoted(MARK)} ] && continue
  if [ -n "$past" ]; then
    real=$d/${name}
    break
  fi
  [ -n "$before" ] || before=$d/${name}
done
unset IFS
set +f
[ -n "$real" ] || real=$before
if [ -z "$real" ]; then
  echo "fleetd: no ${name} on PATH beside fleetd's ${name} wrapper" >&2
  exit 127
fi
order=\${${ORDER_SCRIPT_ENV}:-}
current() {
  [ -n "$order" ] && [ -r "$order" ] || return 0
  now=$(unset GH_TOKEN; . "$order" >/dev/null 2>&1; printf '%s' "\${GH_TOKEN:-}")
  if [ -n "$now" ]; then
    GH_TOKEN=$now
    export GH_TOKEN
  fi
}
current
case "\${GH_TOKEN:-}" in
  ${quoted(UNRENEWED_TOKEN)}|${quoted(BLOCKED_TOKEN)})
    ${remote}
    if [ -n "$remote" ]; then
      if [ "$GH_TOKEN" = ${quoted(UNRENEWED_TOKEN)} ] && [ -n "\${FLEETD_NODE_SOCK:-}" ] && [ -n "$order" ]; then
        # Read again whatever it answered: another agent's ask may have brought the token meanwhile. Why it failed is
        # said only when the token is still the placeholder.
        why=$(${exe.map(quoted).join(" ")} github-token renew 2>&1 </dev/null >/dev/null)
        current
      fi
      case "$GH_TOKEN" in
        ${quoted(BLOCKED_TOKEN)}) echo ${quoted(BLOCKED_LINE)} >&2 ;;
        ${quoted(UNRENEWED_TOKEN)})
          [ -n "\${why:-}" ] && printf '%s\\n' "$why" >&2
          echo ${quoted(UNRENEWED_LINE)} >&2
          ;;
      esac
    fi
    ;;
esac
${name === "git" ? hostToken(addresses) : openingPr}exec "$real" "$@"
`;
}

/** Writes the wrappers (unless they already say the same), puts their folder first on `env`'s PATH and names the
 * order's script for them. Left as it is when they can't be written: commands then keep the token of their shell. */
export function addToPath(home: string, env: Env, orderScript: string, exe: string[], addresses: Addresses = {}): void {
  try {
    for (const name of WRAPPED) writeWrapper(home, name, script(home, name, exe, addresses), binDir(home));
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN agents' git and gh keep the GitHub token of their shell: the wrappers were not written: ${(error as Error).message}`);
    return;
  }
  const path = env.PATH ?? process.env.PATH ?? "";
  env.PATH = path ? `${binDir(home)}:${path}` : binDir(home);
  env[ORDER_SCRIPT_ENV] = orderScript;
}

/** How long the node waits for the hub's renewal: it asks GitHub, then hands the token here. */
const RENEW_WAIT_MS = 45_000;

/**
 * `github_token_renew` for `session`'s `fleetd github-token renew`: `ask` is the hub's renewal of the session's order's
 * token, which hands it to this machine before it answers. A session in a hosted box gets it in the box before the
 * answer too (`sendToBox`), as its `git` reads it there next; else the box's next look would, up to 30 s on, and the
 * push would go out on the placeholder.
 */
export async function renewFor(
  session: string,
  ask: () => Promise<Record<string, unknown>>,
  sendToBox: (session: string) => Promise<void> = mirrorNow,
): Promise<Record<string, unknown>> {
  const answer = await ask();
  if (answer.renewed === "yes") {
    await sendToBox(session).catch((error: unknown) =>
      console.warn(`${new Date().toISOString()} WARN the order's renewed GitHub token didn't go into the session's box now: its next look sends it {"sessionId":"${session}","error":${JSON.stringify((error as Error).message)}}`),
    );
  }
  return answer;
}

export function start(node: Node): void {
  // "/" is in no bot's workspace: the hub knows the call's task by its session.
  onLocal(node, "github_token_renew", (session) =>
    renewFor(session, () => hubCall(node, "github_token_renew", {}, { threadId: session, cwd: "/", waitMs: RENEW_WAIT_MS })),
  );
}
