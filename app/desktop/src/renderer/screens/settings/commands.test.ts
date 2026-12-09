// @vitest-environment happy-dom
// Settings in the palette: every command still opens the page that holds what it names, a page that became a part of
// another (route.ts) opening that page, and a member is offered no Hub page.
import { afterEach, expect, it } from "vitest";
import type { DataLayer } from "../../src/data/queries";
import { commandFor, runCommand } from "../palette";
import { registerSettingsCommands } from "./commands";
import { pageOf, parseRoute } from "./route";

const layer = (admin: boolean): DataLayer =>
  ({
    toolQuery: (tool: string) => ({ queryKey: [tool] }),
    queryClient: { getQueryData: ([tool]: [string]) => (tool === "hub_info" ? { admin, me: { role: admin ? "owner" : "member" } } : { requiredLeft: 0 }) },
  }) as unknown as DataLayer;

/** Where a command goes: the tab its link names, and the page that tab is on. */
const lands = (id: string) => {
  window.location.hash = "";
  if (!runCommand(id)) return null;
  const { tab } = parseRoute(window.location.hash);
  return [tab, pageOf(tab)];
};

let off: (() => void) | undefined;
afterEach(() => {
  off?.();
  window.location.hash = "";
});

it("offers a member no Hub page", () => {
  off = registerSettingsCommands(layer(false));
  for (const id of ["go:hub.machines", "go:hub.agents", "go:hub.profiles", "go:hub.tools", "go:hub.instructions", "go:hub.github", "go:hub.setup"]) expect(commandFor(id), id).toBeUndefined();
  expect(lands("go:settings.devices")).toEqual(["devices", "accounts"]);
});
