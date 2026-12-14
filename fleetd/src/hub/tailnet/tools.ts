// `tailnet_get`, `tailnet_connect` and `tailnet_disconnect`: Tailscale's row in Connections. Reading is any person's;
// the rest is a hub admin's (api/tool_roles.ts), with admin on every machine: the tailnet is the whole workspace's.
import { ToolError } from "../../shared/errors.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { allowsEverywhere } from "../people/tools.ts";
import { connect, disconnect, state } from "./index.ts";

function requireAdmin(caller: Caller): void {
  if (allowsEverywhere(caller, "admin")) return;
  throw new ToolError("forbidden", "Tailscale is workspace-wide: it needs Admin on every machine.", "Ask an owner or admin of the workspace.");
}

export function register(tools: Registry): void {
  tools.add("tailnet_get", (hub) => state(hub));
  tools.add("tailnet_connect", (hub, caller) => (requireAdmin(caller), connect(hub)));
  tools.add("tailnet_disconnect", (hub, caller) => (requireAdmin(caller), disconnect(hub)));
}
