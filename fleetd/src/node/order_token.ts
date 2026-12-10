// An agent's `git` and `gh` take its order's GitHub token as the node holds it at each call. The hub renews an order's
// `GH_TOKEN` while its agents run (hub/github_app/sessions.ts): an App token lasts an hour, and one handed at a launch
// GitHub gave none for is a placeholder until the hub gets one. The node writes each new one to the order's script
// (secrets/env.ts), which a Claude or Antigravity session's shell sources before each command. fx runs its commands
// under `zsh -f`, which reads no such script, so its commands kept the token of its spawn: once that ended, every push
// and `gh` call was refused for the rest of the session. A `git` and a `gh` wrapper first on every order's session's
// PATH read the order's token now, whatever harness runs the command, and say so plainly when it is a placeholder
// GitHub refuses, rather than leave the agent with GitHub's "Invalid username or token".
import { join } from "node:path";
import { BLOCKED_TOKEN, UNRENEWED_TOKEN } from "../shared/github_placeholders.ts";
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
  "fleetd: this order's GitHub token ended or never came, and the workspace hasn't renewed it yet, so GitHub refuses " +
  "GH_TOKEN (\"Invalid username or token\"). Your work is safe: keep it committed, go on with what doesn't need GitHub, " +
  "and push again in a few minutes; if it still fails, tell your lead.";
export const BLOCKED_LINE =
  "fleetd: the GitHub connection of the person who started this order was taken back, so GitHub refuses GH_TOKEN. " +
  "Keep your work committed and tell your lead: they connect GitHub again in Settings › Account › GitHub.";

/** The wrapper for `name` on a node whose home is `home`: the first `name` on PATH outside its folder that isn't a
 * fleetd wrapper, run with the order's `GH_TOKEN` as it is now. */
export function script(home: string, name: (typeof WRAPPED)[number]): string {
  const warnWhen = name === "gh" ? "warn=1" : `warn=\nfor a in "$@"; do\n  case "$a" in ${GIT_REMOTE.join("|")}) warn=1; break ;; esac\ndone`;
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
if [ -n "$order" ] && [ -r "$order" ]; then
  now=$(unset GH_TOKEN; . "$order" >/dev/null 2>&1; printf '%s' "\${GH_TOKEN:-}")
  if [ -n "$now" ]; then
    GH_TOKEN=$now
    export GH_TOKEN
  fi
fi
case "\${GH_TOKEN:-}" in
  ${quoted(UNRENEWED_TOKEN)}|${quoted(BLOCKED_TOKEN)})
    ${warnWhen}
    if [ -n "$warn" ]; then
      if [ "$GH_TOKEN" = ${quoted(BLOCKED_TOKEN)} ]; then echo ${quoted(BLOCKED_LINE)} >&2; else echo ${quoted(UNRENEWED_LINE)} >&2; fi
    fi
    ;;
esac
exec "$real" "$@"
`;
}

/** Writes the wrappers (unless they already say the same), puts their folder first on `env`'s PATH and names the
 * order's script for them. Left as it is when they can't be written: commands then keep the token of their shell. */
export function addToPath(home: string, env: Env, orderScript: string): void {
  try {
    for (const name of WRAPPED) writeWrapper(home, name, script(home, name), binDir(home));
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN agents' git and gh keep the GitHub token of their shell: the wrappers were not written: ${(error as Error).message}`);
    return;
  }
  const path = env.PATH ?? process.env.PATH ?? "";
  env.PATH = path ? `${binDir(home)}:${path}` : binDir(home);
  env[ORDER_SCRIPT_ENV] = orderScript;
}
