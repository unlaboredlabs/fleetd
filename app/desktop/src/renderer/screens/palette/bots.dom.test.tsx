// @vitest-environment happy-dom
// ⌘K with nothing typed: every bot first, the one used last at the top, each with its picture, and two of one name told apart.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ProjectSummary } from "../../../shared/contracts";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { Palette } from "./Palette";
import { PaletteHost } from "./PaletteHost";
import { registerCommands } from "./registry";
import { noteRun } from "./state";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

it("lists the bots by last use with their pictures, and tells two of one name apart", async () => {
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: () => Promise.resolve({ ok: true, output: {} } as never),
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const off = registerCommands([{ id: "theme.toggle", title: "Switch the theme", group: "actions", run: () => undefined }]);
  noteRun("theme.toggle");
  const checkout = { machineId: "devbox", projectId: "b1" };
  const show = (palette: boolean) =>
    act(async () => {
      root.render(
        <UiProvider>
          <DataProvider layer={layer}>
            <PaletteHost />
            {palette ? <Palette initialQuery="" /> : null}
          </DataProvider>
        </UiProvider>,
      );
      await Promise.resolve();
    });
  await show(false);
  act(() => {
    send(live());
    const frame = snapshot(1);
    if (frame.t !== "snapshot") throw new Error("not a snapshot");
    const [first] = frame.snapshot.projects;
    if (first === undefined) throw new Error("no bot");
    const bot = (projectId: string, title: string, lastActivityAt: string, extra: Partial<ProjectSummary> = {}): ProjectSummary => ({ ...first, projectId, title, lastActivityAt, ...extra });
    send({
      t: "snapshot",
      snapshot: {
        ...frame.snapshot,
        projects: [
          bot("a", "Accounts", "2026-07-01T09:00:00Z"),
          bot("b1", "Backend", "2026-07-01T11:00:00Z", { repos: [{ repoId: "r", name: "acme/api", checkout }] }),
          bot("b2", "Backend", "2026-07-03T11:00:00Z", { workspaceRoot: "/home/dev/backend-2" }),
          bot("b3", "Backend", "2026-07-02T11:00:00Z", { workspaceRoot: "/home/dev/backend-3" }),
        ],
      },
    });
  });
  await show(true);
  const rows = [...document.querySelectorAll<HTMLElement>("[role='listbox'] [role='option']")];
  expect(rows.slice(0, 4).map((r) => r.textContent.replace(/ · active.*/u, ""))).toEqual(["BackendNo repo · folder backend-2", "BackendNo repo · folder backend-3", "Backendacme/api", "AccountsChat with the lead"]);
  expect(rows.slice(0, 4).map((r) => r.querySelector("[data-bot]") !== null)).toEqual([true, true, true, true]);
  expect(rows[4]?.textContent).toContain("Switch the theme");
  act(() => root.unmount());
  off();
});
