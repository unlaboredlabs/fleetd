// What the Connections cards for GitCafe and Origin call here: `host_app_get` for everyone who reads the
// workspace; `host_app_test` and `host_app_disconnect` for an owner's or admin's device, as GitHub's are. No key and
// no token crosses any of them.
//
// The service has fleetd's own app on each host, so a host shows here as soon as the service has its app: `setup` until
// the team installs it (`POST /hosts/v1/install`, ./install.ts, which answers the page to open; no `installUrl` is
// given here, as an install that didn't begin there binds nothing), then `connected` or `disconnecting` as its rows
// say. A host whose app isn't set up on the service isn't listed, and its calls find nothing. The hub's other
// `host_app_*` calls make and key a workspace's own app, which a team here has no use for.
import type { HostApp, HostAppDisconnectOutput, HostAppGetOutput } from "fleetd/contracts";
import { APP_HOSTS, type AppHost, hostName } from "fleetd/hub/host_apps/rules";
import { scrubbed } from "fleetd/hub/host_tokens/rules";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { type Call, type Caller, requireRole, type Tx } from "../area.ts";
import { administrator } from "../github/tools.ts";
import { settingsPath } from "../settings_path.ts";
import type { Deps } from "./deps.ts";
import { disconnect, shown, test } from "./disconnect.ts";
import { ensureTick } from "./rows.ts";

const isHost = (v: unknown): v is AppHost => typeof v === "string" && (APP_HOSTS as readonly string[]).includes(v);

function hostIn(input: unknown): AppHost {
  const host = (input as { host?: unknown } | null)?.host;
  if (!isHost(host)) throw new ToolError("invalid", "host: must be gitcafe or origin");
  return host;
}

function requireAdministrator(caller: Caller, host: AppHost): void {
  if (!administrator(caller)) {
    const name = hostName(host);
    throw new ToolError("forbidden", `Only the workspace's owners and admins connect its ${name}.`, `Ask an owner or admin; they connect ${name} in ${settingsPath("Connections")}.`);
  }
}

/** A refusal as the tool's error, in a line a person can act on; whatever it was, never with a token in it. */
async function failing<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("failed", scrubbed(error instanceof Error ? error.message : String(error)));
  }
}

/** `host_app_get`: each host the service has fleetd's app on, as the team stands with it. */
export async function hostAppGet(deps: Deps, tx: Tx, caller: Caller): Promise<HostAppGetOutput> {
  requireRole(caller, "read");
  const apps: HostApp[] = [];
  for (const host of APP_HOSTS) {
    const app = deps.apps[host];
    if (!app) continue;
    // Not installed yet: fleetd's app is there to install, since no time of the team's (`createdAt` says none).
    apps.push((await shown(deps, tx, host)) ?? { host, name: hostName(host), appId: app.appId, state: "setup", createdAt: isoMs(0), ...app.own?.shows });
  }
  return { apps };
}

/** `host_app_test`. */
export async function hostAppTest(deps: Deps, { caller, team, service }: Omit<Call, "tx">, input: unknown): Promise<{ app: HostApp }> {
  const host = hostIn(input);
  requireAdministrator(caller, host);
  return { app: await failing(() => test(deps, service, team, host)) };
}

/** `host_app_disconnect`. */
export async function hostAppDisconnect(deps: Deps, { caller, team, service }: Omit<Call, "tx">, input: unknown): Promise<HostAppDisconnectOutput> {
  const host = hostIn(input);
  requireAdministrator(caller, host);
  return failing(() => disconnect(deps, service, team, host, (tx) => ensureTick(tx, service.clock.now())));
}
