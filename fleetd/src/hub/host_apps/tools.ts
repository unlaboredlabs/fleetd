// `host_app_get`, `host_app_repos`, `host_app_repo_check` and `host_app_rules` for everyone who reads the workspace;
// `host_app_guide`, `host_app_key_set`, `host_app_install`, `host_app_test` and `host_app_disconnect` for an owner's or
// admin's device, checked as the GitHub App's are. The private key comes in sealed to the hub's box key and no key or
// token crosses any of them on the way out.
import { ToolError } from "../../shared/errors.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { administrator } from "../github_app/tools.ts";
import { GhError } from "../train/host_types.ts";
import { scrubbed } from "../host_tokens/rules.ts";
import { rules } from "./clients.ts";
import { type AppHost, HostAppError, hostApps } from "./index.ts";
import { hostName } from "./rules.ts";

export function register(tools: Registry): void {
  tools.add("host_app_get", async (hub, caller) => {
    requireRole(caller, "read");
    return { apps: hostApps(hub).list() };
  });
  tools.add("host_app_guide", async (hub, caller, input) => {
    requireAdministrator(hub, caller, input.host);
    const url = hub.url();
    return hostApps(hub).guide(input.host, {
      name: input.name?.trim() || "fleetd",
      ...(input.organization === undefined ? {} : { organization: input.organization }),
      ...(input.redirect === undefined ? {} : { redirect: input.redirect }),
      ...(url.startsWith("https://") ? { hubUrl: url } : {}),
    });
  });
  tools.add("host_app_key_set", async (hub, caller, input) => {
    requireAdministrator(hub, caller, input.host);
    const pem = keyIn(hub, input.sealed);
    const app = await failing(() =>
      hostApps(hub).keySet(input.host, {
        appId: input.appId,
        pem,
        ...(input.keyId === undefined ? {} : { keyId: input.keyId }),
        ...(input.slug === undefined ? {} : { slug: input.slug }),
        ...(input.redirect === undefined ? {} : { redirect: input.redirect }),
      }),
    );
    return { app };
  });
  tools.add("host_app_install", async (hub, caller, input) => {
    requireAdministrator(hub, caller, input.host);
    return { app: await failing(() => hostApps(hub).install(input.host, input.installationId)) };
  });
  tools.add("host_app_test", async (hub, caller, input) => {
    requireAdministrator(hub, caller, input.host);
    return { app: await failing(() => hostApps(hub).test(input.host)) };
  });
  tools.add("host_app_repos", async (hub, caller, input) => {
    requireRole(caller, "read");
    return failing(() => hostApps(hub).repos(input.host));
  });
  tools.add("host_app_repo_check", async (hub, caller, input) => {
    requireRole(caller, "read");
    return { repo: await failing(() => hostApps(hub).repoCheck(input.repo)) };
  });
  tools.add("host_app_rules", async (hub, caller, input) => {
    requireRole(caller, "read");
    return failing(() => rules(hub, input.repo, input.branch));
  });
  tools.add("host_app_disconnect", async (hub, caller, input) => {
    requireAdministrator(hub, caller, input.host);
    return failing(() => hostApps(hub).disconnect(input.host));
  });
}

function requireAdministrator(hub: Hub, caller: Caller, host: AppHost): void {
  if (!administrator(hub, caller)) {
    const name = hostName(host);
    throw new ToolError(
      "forbidden",
      `Only the workspace's owners and admins set up the workspace's ${name} app.`,
      `Ask an owner or admin to connect ${name} in ${settingsPath("Connections")}.`,
    );
  }
}

/** The private key in `sealed`: `{"key": "<PEM>"}` sealed to the hub's box key. No refusal says any of it. */
function keyIn(hub: Hub, sealed: string): string {
  let key: unknown;
  try {
    const plain = hostApps(hub).opened(sealed);
    key = plain === undefined ? undefined : (JSON.parse(plain) as { key?: unknown }).key;
  } catch {
    key = undefined;
  }
  if (typeof key !== "string" || key.trim() === "") throw new ToolError("invalid", "The key wasn't sealed to this workspace.", "Paste it again.");
  return key;
}

/** A refusal as the tool's error, in a line a person can act on; whatever it was, never with a token in it. */
async function failing<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const message = scrubbed(error instanceof Error ? error.message : String(error));
    if (error instanceof HostAppError) throw new ToolError(error.kind, message);
    if (error instanceof GhError && error.kind === "missing") throw new ToolError("not_found", message);
    throw new ToolError("failed", message);
  }
}
