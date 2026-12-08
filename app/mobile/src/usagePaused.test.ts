// Resume on the phone's held line follows Status: offered only for a bot blocked by a usage pause, on the machine that
// pause is on, and gone once the bot is no longer blocked.
import { expect, it } from "vitest";
import type { ProjectStatusRow } from "./desktop";
import { initial, reduce } from "./store";

const hub = { phase: "connecting", hub: "http://devbox:4790", attempt: 0 } as const;
const row = (projectId: string, more: Partial<ProjectStatusRow>): ProjectStatusRow =>
  ({ projectRef: { machineId: "devbox", projectId }, state: "idle", agentsRunning: 0, asOf: "2026-12-08T10:00:00Z", counts: {}, items: [], ...more }) as ProjectStatusRow;

it("keeps the machine a blocked bot's usage pause is on, and drops it once the bot isn't blocked", () => {
  const paused = reduce(initial(hub), {
    t: "status",
    rows: [
      row("app", { state: "blocked", blockedReason: "paused until 15:00 (usage limit on hosted)", usagePausedOn: "hosted" }),
      row("site", { state: "blocked", blockedReason: "its machine is offline" }),
      row("docs", { usagePausedOn: "devbox" }),
    ],
  });
  expect(paused.usagePaused).toEqual({ "devbox/app": "hosted" });
  const lifted = reduce(paused, { t: "status", rows: [row("app", {})] });
  expect(lifted.usagePaused).toEqual({});
});
