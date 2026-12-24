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

// Stop even while gh is opening the PR, before the host's listing catches up. The
// writer's worktree is fixed even for gh -R from elsewhere or with an explicit --head.
const openingPr = `guard_api() {
  # Hold every API call. Only a recognizable opening leaves a permanent mark.
  guard=read
  pulls= post= method= input= graphql=
  while [ "$#" -gt 0 ]; do
    arg=$1
    # Short flags can be grouped after -i (include response headers).
    case "$arg" in -i?*) arg=-\${arg#-i} ;; esac
    case "$arg" in
      *createPullRequest*) guard=open; return 0 ;;
      */pulls|*/pulls/|*/pulls[?]*) pulls=1 ;;
      graphql|*/graphql) graphql=1 ;;
      -X|--method) method=$2; shift ;;
      -X?*) method=\${arg#-X} ;;
      --method=*) method=\${arg#--method=} ;;
      --input|--input=*|*query=@*) input=1; post=1 ;;
      -f*|-F*|--field|--field=*|--raw-field|--raw-field=*) post=1 ;;
    esac
    shift
  done
  case "\${method#=}" in [Pp][Oo][Ss][Tt]) post=1 ;; "") ;; *) post= ;; esac
  if [ -n "$pulls" ] && [ -n "$post" ]; then guard=open
  elif [ -n "$graphql" ] && [ -n "$input" ]; then guard=unknown
  fi
}
opening_pr() {
  [ "\${FLEETD_WRITER:-}" = 1 ] || return 1
  # gh accepts flags before and between its command words.
  pr= api= opening= preview=
  for arg do
    case "$arg" in
      api) api=1 ;;
      pr) pr=1 ;;
      create|new) opening=$pr ;;
      --help|-h|--dry-run) preview=1 ;;
    esac
  done
  if [ -n "$opening" ] && [ -z "$preview" ]; then guard=open
  elif [ -n "$api" ]; then guard_api "$@"
  else return 1
  fi
}
if opening_pr "$@"; then
  dir=$(git -C "\${FLEETD_WRITER_CWD:-.}" rev-parse --absolute-git-dir) || exit 1
  mkdir -p "$dir/fleetd-pr" || exit 1
  mark=$(mktemp "$dir/fleetd-pr/open.XXXXXX") || exit 1
  # A push has a 20s timeout. Ignore old marks left by a crashed node.
  tries=15
  while :; do
    busy=$(find "$dir" -maxdepth 1 -name 'fleetd-pushing-*' -mmin -2 -print) || busy=unknown
    [ -n "$busy" ] && [ "$tries" -gt 0 ] || break
    sleep 1
    tries=$((tries - 1))
  done
  if [ -n "$busy" ] && [ "$guard" != read ]; then
    echo "fleetd: an automatic push is still running. Please try again." >&2
    status=1
  else
    "$real" "$@"
    status=$?
    if [ "$status" = 0 ] && [ "$guard" = open ]; then exit 0; fi
  fi
  rm -f "$mark"
  rmdir "$dir/fleetd-pr" 2>/dev/null || true
  exit "$status"
fi
`;

/** The wrapper for `name` on a node whose home is `home`: the first `name` on PATH outside its folder that isn't a
 * fleetd wrapper, run with the order's `GH_TOKEN` as it is now, renewed first through `fleetd` (`exe`, its argv) when
 * it is a placeholder for want of one. */
export function script(home: string, name: (typeof WRAPPED)[number], exe: string[], addresses: Addresses = {}): string {
  const remote = name === "gh" ? "remote=1" : `remote=\nfor a in "$@"; do\n  case "$a" in ${GIT_REMOTE.join("|")}) remote=1; break ;; esac\ndone`;
  return `#!/bin/sh
${MARK}
skip=${quoted(binDir(home))}
real=
set -f
IFS=:
for d in $PATH; do
  [ "$d" = "$skip" ] && continue
  [ -f "$d/${name}" ] && [ -x "$d/${name}" ] || continue
  [ "$(head -c 256 "$d/${name}" 2>/dev/null | sed -n '2{p;q;}')" = ${quoted(MARK)} ] && continue
  real=$d/${name}
  break
done
unset IFS
set +f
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
