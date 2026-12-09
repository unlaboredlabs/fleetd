// @vitest-environment happy-dom
// Settings › You › General's Update: nothing while this app and the workspace are up to date, and the answer to Check
// for Updates (the menu and the palette land here for anyone who doesn't update the workspace): checking, a check that
// failed with its Try again, then up to date, kept until the page closes.
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { UpdatesState } from "../../../shared/updates";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { button, click, domRoot, fakeHub, settle } from "../dom.test-util";
import { General } from "./General";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

/** Main's update state as the window hears it (updates/state.ts subscribes once per window). */
let emit: (next: UpdatesState) => void = () => undefined;
const app = (kind: UpdatesState["app"]): UpdatesState => ({ current: "0.9.0", app: kind, release: null });
let checks = 0;

beforeEach(() => {
  checks = 0;
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    version: "0.9.0",
    app: { presence: () => Promise.resolve(true), notify: () => Promise.resolve(true) },
    openExternal: () => Promise.resolve(),
    updates: {
      subscribe: (listener: (next: UpdatesState) => void) => ((emit = listener), () => undefined),
      state: () => new Promise(() => undefined),
      check: () => ((checks += 1), Promise.resolve()),
    },
  });
});
const dom = domRoot({ after: () => vi.unstubAllGlobals() });

/** General for a member of a self-hosted workspace on 0.9.0, this app idle. */
const render = async () => {
  const { hub, push } = fakeHub((tool) =>
    Promise.resolve(
      tool === "hub_info"
        ? { ok: true, output: { version: "0.9.0", protocol: 1, busy: [], admin: false, me: { personId: "p_aaaaaaaa", name: "Sam", role: "member", createdAt: "2026-10-19T10:00:00.000Z" } } }
        : { ok: false, error: { code: "not_found", message: `${tool} isn't faked` } },
    ),
  );
  await dom.render(
    <UiProvider>
      <DataProvider layer={createDataLayer(hub)}>
        <General />
      </DataProvider>
    </UiProvider>,
  );
  await act(async () => {
    push({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1, version: "0.9.0", features: ["hub_update"] } });
    emit(app({ kind: "idle" }));
    await Promise.resolve();
  });
  for (let i = 0; i < 3; i++) await settle();
};

const update = () => [...dom.host.querySelectorAll("h2, h3")].find((h) => h.textContent.trim() === "Update");
const say = async (next: UpdatesState) => {
  await act(async () => {
    emit(next);
    await Promise.resolve();
  });
  await settle();
};

it("says nothing about updates while everything is up to date", async () => {
  await render();
  expect(update()).toBeUndefined();
  expect(dom.host.textContent).not.toContain("Up to date");
});

it("answers Check for Updates: checking, a failed check and its Try again, then up to date until the page closes", async () => {
  await render();
  await say(app({ kind: "checking" }));
  expect(update()).toBeDefined();
  expect(dom.host.textContent).toContain("Checking for updates…");

  await say(app({ kind: "failed", during: "check", reason: "The release server didn't answer." }));
  expect(dom.host.textContent).toContain("Couldn't check for updates");
  await click(button("Try again"));
  expect(checks).toBe(1);

  await say(app({ kind: "current" }));
  expect(update()).toBeDefined();
  expect(dom.host.textContent).toContain("Up to date");
});
