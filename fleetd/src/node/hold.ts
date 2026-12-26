// Holding a node's agents between steps ahead of its update's restart. The hold is a
// file, `<node home>/update/hold`, naming when it ends (epoch ms); `hold.update` beside it notes an update's (an older
// node's `hold.screens`, for a screen-settings restart, is cleared with it). Every session's PreToolUse hook waits while it lasts (`fleetd update-hold`), each waiting call marked
// held (`update/held/<tool_use_id>`). A hold lasts HOLD_LEASE_SECS past the last ask, so one nobody renews lets go.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HOOK_POLL_MS = 1000;

export const holdPath = (home: string) => join(home, "update", "hold");
const heldDir = (hold: string) => join(dirname(hold), "held");
/** The dir a tool call waiting on the hold marks itself held in. */
export const heldDirOf = (home: string) => heldDir(holdPath(home));

/** The held marks go, `update/held/` itself stays. */
export function emptyHeld(home: string) {
  const dir = heldDirOf(home);
  try {
    for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
  } catch {}
}

/** When the hold at `path` ends, or undefined when there is none. */
function until(path: string): number | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    return /^\+?[0-9]+$/.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}

/** What `tool_use_id` may be to name a file. */
const pathSafe = (id: string) => id !== "" && id.length <= 128 && /^[A-Za-z0-9\-_.]+$/.test(id) && !id.startsWith(".");

/** `fleetd update-hold <hold>`: waits while the hold lasts, its tool call marked held meanwhile, then exits 0. */
export async function runHook(hold: string): Promise<number> {
  let input = "";
  try {
    input = await Bun.stdin.text();
  } catch {}
  await waitOut(hold, input);
  return 0;
}

export async function waitOut(hold: string, input: string) {
  let id: string | undefined;
  try {
    const v = JSON.parse(input);
    if (typeof v?.tool_use_id === "string" && pathSafe(v.tool_use_id)) id = v.tool_use_id;
  } catch {}
  const marker = id === undefined ? undefined : join(heldDir(hold), id);
  let marked = false;
  for (;;) {
    const u = until(hold);
    if (u === undefined || Date.now() >= u) break;
    if (!marked && marker !== undefined) {
      try {
        writeFileSync(marker, "");
        marked = true;
      } catch {}
    }
    await Bun.sleep(HOOK_POLL_MS);
  }
  if (marked && marker !== undefined) rmSync(marker, { force: true });
}
