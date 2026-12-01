// `app_build_report`: the phone app says which build it is each time it links to the workspace (its version and build
// number, its native runtime version, the over-the-air update it runs, its channel, and the newest runtime fleetd.sh
// serves updates for when that isn't its own). One row per device key, which people_list shows on the device, so the
// person, the lead and agents can tell a phone that takes no more updates until a newer build is installed. A change
// is one line of the workspace's log too, where the app's errors are (app_errors/tools.ts).
import type { AgentKeyInfo, AppBuild } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Registry } from "../api/registry.ts";
import { isoMs } from "../auth/allows.ts";

/** What a device's app said, without when: two reports that differ only in time are the same. */
const sameApp = (app: AppBuild): string => {
  const { reportedAt: _, ...rest } = app;
  return JSON.stringify(Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))));
};

/** What the app is, in a line: "ios 0.9.198 (198) runtime 9937… update 7ae91b99… edge". */
export const appWords = (app: AppBuild): string =>
  [
    `${app.platform} ${app.version} (${app.build})`,
    app.runtime === undefined ? undefined : `runtime ${app.runtime}`,
    app.update === undefined ? undefined : `update ${app.update}`,
    app.channel,
    app.newestRuntime === undefined ? undefined : `behind: updates are for runtime ${app.newestRuntime} now, a newer build takes them`,
  ]
    .filter((p) => p !== undefined)
    .join(" ");

/** The report as its log line: "app on Ada's iPhone: ios 0.9.198 (198) …". */
export const logLine = (app: AppBuild, from: string): string => `app on ${from}: ${appWords(app)}`;

/** Each device key's app, as last reported. */
export const appBuilds = (hub: Hub): Map<string, AppBuild> => {
  const rows = hub.db.conn.query<{ key_id: string; app: string; reported_ms: number }, []>("SELECT key_id, app, reported_ms FROM app_builds").all();
  const out = new Map<string, AppBuild>();
  for (const r of rows) {
    try {
      out.set(r.key_id, { ...(JSON.parse(r.app) as AppBuild), reportedAt: isoMs(r.reported_ms) });
    } catch {
      // A row this hub can't read is no app to show.
    }
  }
  return out;
};

/** `devices` with the app each one last reported. */
export const withApps = (hub: Hub, devices: AgentKeyInfo[]): AgentKeyInfo[] => {
  const apps = appBuilds(hub);
  return devices.map((d) => {
    const app = apps.get(d.keyId);
    return app === undefined ? d : { ...d, app };
  });
};

export function register(tools: Registry): void {
  tools.add("app_build_report", (hub, caller, input) => {
    if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device reports the app it runs.");
    const { reportedAt: _, ...app } = input.app;
    const before = hub.db.conn.query<{ app: string }, [string]>("SELECT app FROM app_builds WHERE key_id = ?").get(caller.keyId);
    let changed = true;
    try {
      changed = before === null || sameApp(JSON.parse(before.app) as AppBuild) !== sameApp(app);
    } catch {
      // Unreadable: written again.
    }
    hub.db.conn
      .query("INSERT INTO app_builds (key_id, app, reported_ms) VALUES (?, ?, ?) ON CONFLICT (key_id) DO UPDATE SET app = excluded.app, reported_ms = excluded.reported_ms")
      .run(caller.keyId, JSON.stringify(app), hub.clock.now());
    if (changed) console.info(logLine(app, caller.person === undefined ? caller.name : `${caller.name} (${caller.person.name})`));
    return { changed };
  });
}
