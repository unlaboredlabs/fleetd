// Agents' `bun` installs copy packages out of bun's install cache instead of hard-linking them. On Linux bun hard-links
// every file under node_modules to its one cache (~/.bun/install/cache), shared by every worktree on the machine, so an
// agent editing an installed file in place (a fix tried in a dependency) changed the cache's copy and every other
// worktree's with it: on the devbox one such edit broke every other agent's tests at import until it was put back by
// hand. Bun takes its backend only as a flag (no variable, no bunfig key), so a `bun` wrapper first on the agent's PATH
// (and its setup commands') adds `--backend=copyfile` to the commands that install. A worktree's own copies cost disk
// and a little install time; the cache itself is unchanged and still saves the downloads.
import { join } from "node:path";
import { writeWrapper } from "./build_slots.ts";
import type { Env } from "./util.ts";

/** The wrapper's folder: its own, so putting it on a PATH brings no other wrapper (build_slots.ts's cargo). */
export const binDir = (home: string) => join(home, "bun-copies");

/** The wrapper's mark, its second line: how one fleet's wrapper knows another's, so neither runs the other as bun. */
export const MARK = "# fleetd's: an agent's bun install copies packages out of bun's shared cache, never hard-links them.";

/** Bun's commands that install packages into node_modules (`ci` is `install --frozen-lockfile`). */
export const INSTALLS = ["install", "i", "ci", "add", "a", "update", "remove", "rm", "link"];

const quoted = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/** The wrapper for a node whose home is `home`: the first `bun` on PATH outside its folder that isn't a fleetd wrapper,
 * run with `--backend=copyfile` after an installing command; any other command as it is. */
export function script(home: string): string {
  return `#!/bin/sh
${MARK}
skip=${quoted(binDir(home))}
real=
set -f
IFS=:
for d in $PATH; do
  [ "$d" = "$skip" ] && continue
  [ -f "$d/bun" ] && [ -x "$d/bun" ] || continue
  [ "$(head -c 256 "$d/bun" 2>/dev/null | sed -n '2{p;q;}')" = ${quoted(MARK)} ] && continue
  real=$d/bun
  break
done
unset IFS
set +f
if [ -z "$real" ]; then
  echo "fleetd: no bun on PATH beside fleetd's bun wrapper" >&2
  exit 127
fi
case "$1" in
  ${INSTALLS.join("|")})
    command=$1
    shift
    exec "$real" "$command" --backend=copyfile "$@"
    ;;
esac
exec "$real" "$@"
`;
}

/** Writes the wrapper (unless it already says the same) and puts its folder first on `env`'s PATH. Left as it is when
 * the wrapper can't be written: installs then hard-link, as bun does by default. */
export function addToPath(home: string, env: Env): void {
  try {
    writeWrapper(home, "bun", script(home), binDir(home));
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN agents' bun installs will hard-link bun's shared cache: the bun wrapper was not written: ${(error as Error).message}`);
    return;
  }
  const path = env.PATH ?? process.env.PATH ?? "";
  env.PATH = path ? `${binDir(home)}:${path}` : binDir(home);
}
