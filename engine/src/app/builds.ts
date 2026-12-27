// `app_build_report` (the hub's app_builds/tools.ts): the phone app says which build it is each time it links to the
// workspace (its version and build number, its native runtime version, the over-the-air update it runs, its channel,
// and the newest runtime fleetd.sh serves updates for when that isn't its own). One row in `app_builds` per device key
// of the team, which people_list shows on the device (src/keys/index.ts), so the person, the
// lead and agents can tell a phone that takes no more updates until a newer build is installed. A change is one line
// of the log, in the hub's words (its `appWords`, which fleetd's package doesn't export). Each report also marks in
// `app_build_seen` when its build and update were first and last seen in the team: how soon a
// build reached the team's devices, and how long it stayed.
import type { AppBuild, AppBuildReportInput, AppBuildReportOutput } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import { type Call, isHuman, type Tx } from "../area.ts";

/** What a device's app said, without when, its keys in order: two reports that differ only in time are the same. */
const kept = (app: AppBuild): string => {
  const { reportedAt: _, ...rest } = app;
  return JSON.stringify(Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))));
};

/** What the app is, in a line: "ios 0.9.198 (198) runtime 9937… update 7ae91b99… edge". */
const appWords = (app: AppBuild): string =>
  [
    `${app.platform} ${app.version} (${app.build})`,
    app.runtime === undefined ? undefined : `runtime ${app.runtime}`,
    app.update === undefined ? undefined : `update ${app.update}`,
    app.channel,
    app.newestRuntime === undefined ? undefined : `behind: updates are for runtime ${app.newestRuntime} now, a newer build takes them`,
  ]
    .filter((p) => p !== undefined)
    .join(" ");

export async function appBuildReport(call: Call, input: AppBuildReportInput): Promise<AppBuildReportOutput> {
  const { tx, caller } = call;
  if (!isHuman(caller)) throw new ToolError("forbidden", "Only a person's device reports the app it runs.", "Send it from the fleetd app, paired with the workspace.");
  const app = kept(input.app);
  // The row as it was: `old` is the row before this statement's update, null for a first report.
  const [row] = await tx<{ old: string | null }[]>`
    with before as (select app from app_builds where key_id = ${caller.keyId})
    insert into app_builds (key_id, app, reported_ms) values (${caller.keyId}, ${app}, ${call.clock.now()})
    on conflict (team_id, key_id) do update set app = excluded.app, reported_ms = excluded.reported_ms
    returning (select app from before) as old`;
  const changed = row?.old !== app;
  await seen(tx, input.app, call.clock.now());
  if (changed) console.info(`app on ${caller.person === undefined ? caller.name : `${caller.name} (${caller.person.name})`}: ${appWords(JSON.parse(app) as AppBuild)}`);
  return { changed };
}

/** Rows of app_build_seen go this long after their build's last report. */
const SEEN_KEPT_MS = 90 * 86_400_000;

/** Marks `app`'s build and update seen at `now`: its first time, or its latest. */
async function seen(tx: Tx, app: AppBuild, now: number): Promise<void> {
  const [row] = await tx<{ fresh: boolean }[]>`
    insert into app_build_seen (platform, build, update_id, version, first_ms, last_ms)
    values (${app.platform}, ${app.build}, ${app.update ?? ""}, ${app.version}, ${now}, ${now})
    on conflict (team_id, platform, build, update_id) do update
      set last_ms = greatest(app_build_seen.last_ms, excluded.last_ms), version = excluded.version
    returning (xmax = 0) as fresh`;
  // A new build is rare: the team's rows past keeping go then, not on every link.
  if (row?.fresh) await tx`delete from app_build_seen where last_ms <= ${now - SEEN_KEPT_MS}`;
}
