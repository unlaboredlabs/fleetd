// @vitest-environment happy-dom
// Settings › Bots › Repos of a bot on fleetd's computers: its own repo has Remove…, which says the bot then runs with no
// repo (one fleetd's GitHub App doesn't reach keeps its lead from starting) and takes it off (project_repo_remove),
// showing what the hub says; Add a repo stays for the next one. A bot on the team's own machine keeps its own directory.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectRepo } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { RepoSection } from "./RepoSetting";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-19T10:00:00.000Z";
const NEXT =
  "The bot holds no repo now: its lead's folder starts empty at its next start, and what was pushed to octocat/hello-world stays there. project_repo_add adds another.";

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown }>;

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fleetd", { platform: "linux", fixture: null });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/** The bot `machineId/spill`, its folder a clone of octocat/hello-world, as Settings › Bots shows it. */
const render = async (machineId: string) => {
  const own: ProjectRepo = { repoId: "R1", name: "hello-world", checkout: { machineId, projectId: "spill" }, repoKey: "github.com/octocat/hello-world", base: "master" };
  let send: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "project_repo_remove") return Promise.resolve({ ok: true, output: { removed: own, cancelled: [], next: NEXT } });
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <RepoSection project={{ machineId, projectId: "spill", title: "Spill test", workspaceRoot: "/home/fleetd/bots/spill-test" }} settings={undefined} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    send({ t: "state", state: { phase: "live", hub: "https://cloud.example", protocol: 1 } });
    send({
      t: "snapshot",
      snapshot: {
        cursor: 1,
        attention: [],
        machines: machineId === "hosted" ? [] : [{ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }],
        projects: [
          {
            machineId,
            projectId: "spill",
            title: "Spill test",
            workspaceRoot: "/home/fleetd/bots/spill-test",
            threads: { running: 0, waiting: 0, idle: 0, failed: 0 },
            lastActivityAt: AT,
            repos: [own],
          },
        ],
      },
    } as HubFrame);
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
};

const removeButton = () => document.querySelector<HTMLElement>('section[aria-label="Repos"] [role="listitem"][aria-label="hello-world"] button');
const button = (text: string) => {
  const el = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);
  if (el === undefined) throw new Error(`no button ${text}`);
  return el;
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click();
    await Promise.resolve();
  });
  await settle();
};

it("takes its own repo off a bot on fleetd's computers once asked, saying the bot then runs with no repo", async () => {
  await render("hosted");
  const remove = removeButton();
  expect(remove?.textContent).toBe("Remove…");
  await click(remove as HTMLElement);
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Remove hello-world from Spill test?");
  expect(dialog?.textContent).toContain(
    "Its agents stop, and the bot runs with no repo: its folder on fleetd's computers starts empty. What was pushed to octocat/hello-world stays on GitHub. You can add another repo after.",
  );
  expect(calls.some((c) => c.tool === "project_repo_remove")).toBe(false);
  await click(button("Remove repo"));
  expect(calls).toContainEqual({ tool: "project_repo_remove", input: { machineId: "hosted", projectId: "spill", name: "hello-world" } });
  expect(document.querySelector('section[aria-label="Repos"]')?.textContent).toContain(`hello-world removed. ${NEXT}`);
});

it("keeps a bot's own directory on the team's own machine: no Remove on it", async () => {
  await render("devbox");
  expect(document.querySelector('section[aria-label="Repos"] [role="listitem"][aria-label="hello-world"]')).not.toBeNull();
  expect(removeButton()).toBeNull();
});
