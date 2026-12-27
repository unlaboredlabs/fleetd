// What an agent's agent-browser is told, with nothing of the machine's: the pinned release, the action policy a
// session gives it (sealed once a value was filled), and its claude's environment for it. The node writes them under
// its home (./agent_browser.ts); a service with no node writes the policy where the box's agent-browser reads it.

import { shq } from "../../sandbox/providers/shell.ts";
import wait from "./agent_browser_wait.mjs" with { type: "text" };

/** The pinned agent-browser. */
export const VERSION = "0.45.1";

/** The actions every session denies: connecting to a browser other than the session's. */
export const ALWAYS_DENIED = ["connect"];
/** And those a session that filled a credential denies too: anything that reads a value back. */
export const CREDENTIAL_DENIED = ["evaluate", "inputvalue", "addinitscript", "addscript"];

/** The policy file's text for a session, with credentials filled or not. */
export const policy = (credentials: boolean) =>
  `${JSON.stringify({ default: "allow", deny: credentials ? [...ALWAYS_DENIED, ...CREDENTIAL_DENIED] : ALWAYS_DENIED })}\n`;

const launcherDir = (bin: string) => `${bin}/session`;

// A running agent keeps its launch environment across node restarts. Only the port goes in the shared
// launcher. Keep the agent's own signed path and leave the daemon that remembers the old address behind.
const currentProxy = (port: number) => `case "$AGENT_BROWSER_CDP" in
  ws://127.0.0.1:${port}/*) ;;
  ws://127.0.0.1:*/devtools/browser/*)
    export AGENT_BROWSER_CDP="ws://127.0.0.1:${port}/devtools/browser/\${AGENT_BROWSER_CDP##*/}"
    export AGENT_BROWSER_SESSION="$AGENT_BROWSER_SESSION-${port}"
    ;;
esac
`;

/** Install this file at node start, or at agent launch in a box with a fixed relay port. The CLI
 * reports a missing policy as a denial and has no custom error text. An ended browser leaves an empty file. */
export const sessionLauncher = (bin: string, port?: number) => ({
  path: `${launcherDir(bin)}/agent-browser`,
  mode: 0o755,
  text: `#!/bin/sh
if [ ! -s "$AGENT_BROWSER_ACTION_POLICY" ]; then
  echo 'No browser is open. Call session_start to open one.' >&2
  exit 1
fi
${port === undefined ? "" : currentProxy(port)}cli="\${0%/*}/../agent-browser"
if [ "$1" = wait ] || { [ "$1" = --json ] && [ "$2" = wait ]; }; then
  runtime=$(command -v bun || command -v node)
  if [ -n "$runtime" ]; then exec "$runtime" -e ${shq(wait)} -- "$cli" "$@"; fi
fi
exec "$cli" "$@"
`,
});

/** A session's claude's environment for its browser: agent-browser (its launcher first on PATH when given) at the
 * session's proxy `cdp`, with a daemon and the policy file at `policyPath` of its own. */
export function sessionEnv(o: { thread: string; cdp: string; policyPath: string; bin?: string; path?: string | undefined }): [string, string][] {
  // Keep the native bin on PATH too so the node mirrors both into a hosted box.
  const path: [string, string][] = o.bin ? [["PATH", [launcherDir(o.bin), o.bin, o.path].filter(Boolean).join(":")]] : [];
  return [...path, ["AGENT_BROWSER_CDP", o.cdp], ["AGENT_BROWSER_SESSION", `fleetd-${o.thread}`], ["AGENT_BROWSER_ACTION_POLICY", o.policyPath]];
}
