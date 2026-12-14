// Bot p1 ("storefront") on machine devbox, its settings page over a fake hub: what the tests of one of its settings
// share.
import { act } from "react";
import { vi } from "vitest";
import type { ProjectSettings as Settings, RawCall } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { sectionRead } from "./projectReads.test-util";
import { ProjectSettings } from "./Projects";

/** What project_settings_get answers unless a test says otherwise. */
export const SETTINGS: Settings = {
  machineId: "devbox",
  projectId: "p1",
  title: "storefront",
  workspaceRoot: "/home/w/src/storefront",
  setup: { commands: [], inputs: [] },
  env: [],
};

/** The hub's snapshot: devbox online, and p1 on it with `summary` in its summary; `at` its last activity. */
export const projectSnapshot = (summary: Record<string, unknown>, cursor = 1, at = "2026-11-09T10:00:00.000Z"): HubFrame => ({
  t: "snapshot",
  snapshot: {
    cursor,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: at, tags: [] }],
    projects: [
      {
        machineId: "devbox",
        projectId: "p1",
        title: "storefront",
        workspaceRoot: "/home/w/src/storefront",
        threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
        lastActivityAt: at,
        ...summary,
      },
    ],
  },
});

type Page = {
  /** Answers a call before the page's empty section reads do; undefined leaves it to them, then to `settings`. */
  answer?: (tool: string, input: unknown) => ReturnType<RawCall> | undefined;
  /** What project_settings_get (and any other call left over) answers. */
  settings?: () => Settings;
  /** Runs with the test's root made, after the page's own setup; `after` once it is gone. */
  before?: () => void;
  after?: () => void;
};

/** The page, rendered in each test by `render`; `calls` what it asked the hub, `sets` its project_settings_set inputs. */
export function projectPage({ answer, settings = () => SETTINGS, before, after }: Page = {}) {
  let calls: Call[] = [];
  const dom = domRoot({
    before: () => {
      calls = [];
      window.location.hash = "#/settings/projects?for=devbox/p1";
      vi.stubGlobal("fleetd", { platform: "linux" });
      before?.();
    },
    after: () => {
      document.body.innerHTML = "";
      vi.unstubAllGlobals();
      after?.();
    },
  });

  /** Renders the page, then sends `first` once the link is up; returns how to send a later frame. */
  const render = async (first: HubFrame, tab: "projects" | "rules" = "projects") => {
    const { hub, push } = fakeHub((tool, input) => answer?.(tool, input) ?? Promise.resolve(sectionRead(tool) ?? { ok: true, output: { settings: settings() } }), calls);
    await dom.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <ProjectSettings route={{ tab, prompt: null, for: "devbox/p1" }} />
        </DataProvider>
      </UiProvider>,
    );
    await act(async () => {
      push(LIVE);
      push(first);
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    await settle();
    return async (frame: HubFrame) => {
      await act(async () => {
        push(frame);
        await new Promise((r) => setTimeout(r, 0));
      });
      await settle();
    };
  };

  return {
    render,
    remount: dom.remount,
    get calls() {
      return calls;
    },
    sets: () => calls.filter((c) => c.tool === "project_settings_set").map((c) => c.input),
  };
}
