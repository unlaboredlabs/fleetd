// @vitest-environment happy-dom
// A screen that ends while you watch it: its last picture stays until its recording is played, never a blank player.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { ProjectSummary } from "../../../shared/contracts";
import { AT, event, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { SessionView } from "./SessionView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const done = () => Promise.resolve();
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
const dom = domRoot({ before: () => vi.stubGlobal("fleetd", { platform: "linux", fixture: null, hub: { watch: done, input: done } }) });

const watch = async (more: Partial<ProjectSummary> = {}) => {
  const row: Record<string, unknown> = { sessionId: "s1", projectRef: project, threadId: "t1", purpose: "Check the menu", state: "live", startedAt: AT };
  const { hub, push } = fakeHub((tool) =>
    Promise.resolve(tool === "browser_sessions" ? { ok: true as const, output: { sessions: [{ ...row }] } } : { ok: false as const, error: { code: "not_found", message: tool } }),
  );
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <SessionView project={project} id="s1" />
      </DataProvider>
    </UiProvider>,
  );
  const snap = snapshot(1);
  if (snap.t !== "snapshot") throw new Error("expected a snapshot");
  act(() => {
    push(live(["browser_sessions"]));
    push({ ...snap, snapshot: { ...snap.snapshot, projects: snap.snapshot.projects.map((p) => ({ ...p, ...more })) } });
  });
  for (let i = 0; i < 6; i++) await settle();
  return { row, push };
};
const frame = (seq: number, jpegB64: string) => ({ t: "browser_frame", frame: { sessionId: "s1", seq, width: 1280, height: 800, url: "https://menu.example/", jpegB64 } }) as never;

it("stays on its last picture once it ends", async () => {
  const { row, push } = await watch();
  act(() => push(frame(1, "Zmlyc3Q=")));
  await settle();
  act(() => push(frame(2, "bGFzdA==")));
  for (let i = 0; i < 20 && dom.host.querySelector("img[src$='bGFzdA==']") === null; i++) await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(dom.host.querySelector("[data-screen='sessions.live']")).not.toBeNull();
  Object.assign(row, { state: "saving", endedAt: AT });
  act(() => push(event(2, "browser.session", { sessionId: "s1", state: "saving" })));
  for (let i = 0; i < 20 && dom.host.querySelector("[data-screen='sessions.replay']") === null; i++) await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(dom.host.querySelector("[data-screen='sessions.replay']")).not.toBeNull();
  expect(dom.host.querySelector("[data-last]")?.getAttribute("src")).toBe("data:image/jpeg;base64,bGFzdA==");
});

it("names no agent or model in Simple view", async () => {
  await watch();
  expect(dom.host.querySelector("a[aria-label^='Open its agent']")).not.toBeNull();
  dom.remount();
  await watch({ simpleMode: true });
  expect(dom.host.textContent).toContain("Check the menu");
  expect(dom.host.querySelector("a[aria-label^='Open its agent']")).toBeNull();
});
