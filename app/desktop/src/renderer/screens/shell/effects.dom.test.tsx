// @vitest-environment happy-dom
// What the main process asks of a window it has only just opened, before the screens' own commands are there.
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { useMainProcess } from "./effects";
import { currentRoute } from "./navigation";

const main = vi.hoisted(() => {
  const main = { command: (_id: string): void => undefined };
  vi.stubGlobal("fleetd", { platform: "darwin", app: { onMenuCommand: (on: typeof main.command) => ((main.command = on), () => undefined), onOpen: () => () => undefined } });
  return main;
});

const page = domRoot();

it("opens Settings › General, or New bot, for a command that opened the window", async () => {
  const { hub } = fakeHub(() => Promise.resolve({ ok: true, output: {} }));
  const layer = createDataLayer(hub, Date.now, "effects");
  function Frame() {
    useMainProcess();
    return null;
  }
  await act(async () => {
    page.root.render(<DataProvider layer={layer}><Frame /></DataProvider>);
    await Promise.resolve();
  });
  await act(async () => {
    main.command("settings.open");
    await settle();
  });
  expect(currentRoute()).toMatchObject({ id: "settings", tab: "general" });
  await act(async () => {
    main.command("go:projects.add");
    await settle();
  });
  expect(currentRoute()).toMatchObject({ id: "projects.add" });
});
