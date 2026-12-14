// `timings_report`: the sections an app timed, from open until their data showed, with the calls each waited for;
// `timings_get`: the slowest sections and calls with what each waited on, for the workspace's admins and agents' keys that are admin on every machine.
import { SLOW_MS } from "../../shared/timing.ts";
import { isHuman } from "../api/grants.ts";
import type { Registry } from "../api/registry.ts";
import { TOOLS } from "../api/tool_roles.ts";
import { administrator, allowsEverywhere } from "../people/tools.ts";
import { ToolError } from "../../shared/errors.ts";
import { isoMs } from "../store/time.ts";
import { timings } from "./index.ts";

/** Slow sections a key's reports log in an hour; past it they are still kept, not logged. */
export const LOGGED_PER_HOUR = 60;
const HOUR_MS = 3_600_000;
/** Names `timings_get` counts at most. */
const COUNTS = 50;

export function register(tools: Registry): void {
  const windows = new Map<string, { start: number; logged: number }>();
  tools.add("timings_report", (hub, caller, input) => {
    const now = hub.clock.now();
    let w = windows.get(caller.keyId);
    if (w === undefined || now - w.start >= HOUR_MS) {
      w = { start: now, logged: 0 };
      windows.set(caller.keyId, w);
    }
    const at = isoMs(now);
    let kept = 0;
    for (const s of input.sections) {
      // Only the workspace's own tools' names: what an app says it waited on is never free text.
      const calls = (s.calls ?? []).filter((c) => c.tool in TOOLS).sort((a, b) => b.ms - a.ms);
      if (!timings(hub).add({ what: "section", name: s.name, at, ms: s.ms, ...(calls.length > 0 ? { calls } : {}) })) continue;
      kept++;
      if (w.logged >= LOGGED_PER_HOUR) continue;
      w.logged++;
      const waited = calls.map((c) => `${c.tool} ${c.ms} ms${c.rid === undefined ? "" : ` (${c.rid})`}`).join(", ");
      console.info(`slow section ${JSON.stringify({ section: s.name, ms: s.ms, waited })}`);
    }
    return { kept };
  });

  tools.add("timings_get", (hub, caller, input) => {
    // A person reads them as Usage is read, an owner or admin of the workspace; an agent, to debug from them, on the
    // same terms: with a key that is admin on every machine, as they are the whole workspace's.
    if (isHuman(caller) && administrator(hub, caller) === undefined) {
      throw new ToolError(
        "forbidden",
        "The slowest sections and calls are for the workspace's owners and admins.",
        "Ask an owner or admin of the workspace: they are on Settings › Usage.",
      );
    }
    if (!isHuman(caller) && !allowsEverywhere(caller, "admin")) {
      throw new ToolError(
        "forbidden",
        "The slowest sections and calls are workspace-wide: an agent's key needs Admin on every machine.",
        "Use an Admin key for all machines (`--machines '*'`).",
      );
    }
    const ledger = timings(hub);
    const slowest = ledger.slowest(input.what).slice(0, input.limit ?? 20);
    return {
      budgetMs: SLOW_MS,
      since: ledger.since,
      counts: ledger.counts(input.what).slice(0, COUNTS),
      slowest,
      ...(slowest.length === 0 ? { next: `Nothing took ${SLOW_MS} ms or more since ${ledger.since}.` } : {}),
    };
  });
}
