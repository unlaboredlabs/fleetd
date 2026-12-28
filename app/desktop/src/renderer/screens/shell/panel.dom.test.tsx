// @vitest-environment happy-dom
// Which of the panel's widths a view takes: a simple bot's page and the lists it opens are narrow, with a saved width
// of their own; what opens from them, and every other bot's panel, are as they were.
import { act, useLayoutEffect } from "react";
import { expect, it, vi } from "vitest";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { useProjectPanel, type ProjectPanelState } from "./panel";
import { readWidths } from "./panelWidth";
import { listView, panelRoute, parseHash, toHash, type PanelView } from "./routes";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
const dom = domRoot({ before: () => window.localStorage.clear() });

let panel: ProjectPanelState;
function Panel({ view }: { view: PanelView }) {
  const now = useProjectPanel({ id: "project", project, message: null, panel: view });
  useLayoutEffect(() => {
    panel = now;
  });
  return null;
}

const open = async (view: PanelView, simpleMode: boolean) => {
  const { hub, push } = fakeHub(() => new Promise(() => undefined));
  const layer = createDataLayer(hub);
  await dom.render(
    <UiProvider>
      <DataProvider layer={layer}>
        <Panel view={view} />
      </DataProvider>
    </UiProvider>,
  );
  act(() => {
    push(live());
    const frame = snapshot(1);
    push(frame.t === "snapshot" ? { ...frame, snapshot: { ...frame.snapshot, projects: frame.snapshot.projects.map((p) => ({ ...p, simpleMode })) } } : frame);
  });
  await settle();
  return panel.mode;
};

const FILE: PanelView = { tab: "artifacts", artifact: "menu" };

it("is narrow on a simple bot's page and its lists alone", async () => {
  for (const tab of ["agents", "artifacts", "pinned"] as const) {
    expect(await open(listView(tab), true)).toBe("simple");
    expect(await open(listView(tab), false)).toBe("normal");
  }
  expect(await open({ tab: "prs", pr: { repo: "acme/shop", number: 7 } }, true)).toBe("normal");
  expect(await open(FILE, true)).toBe("normal");
  act(() => panel.onWide(true));
  expect(panel.mode).toBe("wide");
});

it("keeps its own width on a link to an agent, which opens a simple bot's page", async () => {
  const linked = parseHash(toHash(panelRoute(project, { tab: "agents", agent: "T1" })));
  if (linked.id !== "project" || linked.panel === undefined) throw new Error("the link names no view");
  expect(await open(linked.panel, true)).toBe("simple");
  act(() => panel.setWidth(panel.mode, 445));
  await open(linked.panel, false);
  expect(panel.mode).toBe("normal");
  expect(panel.widths).toEqual({ simple: 445, normal: null, wide: null });
});

it("remembers the width you give it apart from every other bot's", async () => {
  await open(listView("agents"), true);
  act(() => panel.setWidth("simple", 380));
  await open(listView("agents"), false);
  expect(readWidths()).toEqual({ simple: 380, normal: null, wide: null });
  act(() => panel.setWidth("normal", 460));
  await open(listView("agents"), true);
  expect(panel.widths[panel.mode]).toBe(380);
});
