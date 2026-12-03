// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider, HubScope } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { AddProjectScreen } from "./AddProjectScreen";
import { addUi, closeAddProject, openAddProject, pickHub, pickMachine, useAddUi } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-10-27T10:00:00.000Z";
const ROOT = "/home/w/fleetd/projects";

const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [
      { machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] },
      { machineId: "buildbox", name: "buildbox", nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] },
    ],
    // An empty folder that is already a project.
    projects: [{ machineId: "devbox", projectId: "p3", title: "Old notes", workspaceRoot: `${ROOT}/old-notes`, threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: AT }],
  },
};

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ tool: string; input: unknown }>;
/** project_discover's machine: with a projects root, or from a node too old to make a folder. */
let projectsRoot: string | undefined;
/** Set, project_add answers only once it is called: a create still running. */
let held: (() => void) | undefined;
/** A hub with nothing that runs agents: no machine, nothing found (a cloud team before its first computer). */
let bare: boolean;
/** hub_info's role for this app's person. */
let role: "owner" | "member";
/** A fleetd cloud team, whose GitHub isn't connected: project_discover's GitHub says so. */
let cloud: boolean;
/** Set, project_discover answers only once it is called: the machines still being looked for. */
let looking: (() => void) | undefined;
/** project_settings_set refuses: a Who merges the workspace won't take. */
let mergesRefused: boolean;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
  projectsRoot = ROOT;
  held = undefined;
  bare = false;
  role = "owner";
  cloud = false;
  looking = undefined;
  mergesRefused = false;
  window.location.hash = "#/projects/add";
  vi.stubGlobal("fleetd", {
    platform: "linux",
    system: { hostName: () => Promise.resolve("laptop") },
    projects: { pickFolder: () => Promise.resolve(null) },
  });
});
afterEach(() => {
  act(() => closeAddProject());
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

/** The modal while it is open, as ProjectsHost mounts it. */
function Shown() {
  return useAddUi().open ? <AddProjectScreen /> : null;
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const render = async () => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "1", protocol: 1, busy: [], me: { personId: "p_aaaaaaaa", name: "Sam", role, createdAt: AT } } });
      if (tool === "project_discover" && bare) return Promise.resolve({ ok: true, output: { machines: [], github: { owners: [], repos: [] } } });
      if (tool === "project_discover" && looking !== undefined) {
        const machine = { machineId: "devbox", online: true, cloneRoot: "/home/w/src", repos: [], projectsRoot: ROOT };
        return new Promise((resolve) => (looking = () => resolve({ ok: true, output: { machines: [machine], github: { owners: [], repos: [] }, best: "devbox" } })));
      }
      if (tool === "project_discover") {
        const machine = { machineId: "devbox", online: true, cloneRoot: "/home/w/src", repos: cloud ? [] : [{ path: "/home/w/code/notes-cli", name: "notes-cli" }], ...(projectsRoot ? { projectsRoot } : {}) };
        const other = { machineId: "buildbox", online: true, cloneRoot: "/home/b/src", repos: [], projectsRoot: "/home/b/fleetd/projects" };
        const github = cloud
          ? { owners: [], repos: [], problem: { code: "gh_unavailable", message: "GitHub isn't connected", fix: "an owner or admin installs fleetd's GitHub App in Settings › Workspace › Setup › GitHub" } }
          : { owners: [], repos: [] };
        return Promise.resolve({ ok: true, output: { machines: [machine, other], github, best: "devbox" } });
      }
      if (tool === "project_add") {
        const { title, path } = input as { title: string; path?: string };
        const at = path ?? `${ROOT}/${title.toLowerCase().replace(/ /gu, "-")}`;
        const answer =
          title === "Old notes"
            ? { ok: false as const, error: { code: "invalid", message: `${ROOT}/old-notes on devbox already holds files`, fix: "Give the bot another name" } }
            : { ok: true as const, output: { machineId: "devbox", path: at, projectId: "p9", created: true, inspect: { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "a plain folder with no git", notes: [] } } };
        if (held !== undefined) return new Promise((resolve) => (held = () => resolve(answer)));
        return Promise.resolve(answer);
      }
      if (tool === "project_settings_set" && mergesRefused) return Promise.resolve({ ok: false, error: { code: "forbidden", message: "Only a person picks who merges a bot's PRs." } });
      if (tool === "project_repo_add") {
        const { url } = input as { url?: string };
        if (url === "acme/broken") return Promise.resolve({ ok: false, error: { code: "not_found", message: "gh on the workspace can't see acme/broken", fix: "Run gh auth login with an account that can read it" } });
        return Promise.resolve({ ok: true, output: { path: `/home/w/src/${url?.split("/")[1] ?? "x"}`, addId: "a1" } });
      }
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  openAddProject();
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          {cloud ? (
            <HubScope hub={{ id: layer.hub, label: "sam", layer, cloud: true }}>
              <Shown />
            </HubScope>
          ) : (
            <Shown />
          )}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener(bare ? { ...snapshot, snapshot: { ...snapshot.snapshot, machines: [], projects: [] } } : snapshot);
    await new Promise((r) => setTimeout(r, 0));
  });
  await settle();
  return listener;
};

const field = (label: string): HTMLInputElement => {
  const el = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (el === null) throw new Error(`no field ${label}`);
  return el;
};
const type = async (el: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const button = (text: string): HTMLButtonElement | undefined => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const press = async (el: Element | undefined | null) => {
  if (el === undefined || el === null) throw new Error("nothing to press");
  await act(async () => {
    (el as HTMLElement).click();
    await Promise.resolve();
  });
  await settle();
};
const key = async (el: HTMLElement, k: string) => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await settle();
};
/** + then a repo typed into its field and added with Enter. */
const addRepo = async (text: string) => {
  await press(document.querySelector('button[aria-label="Add a repo"]'));
  await type(field("Repo to add"), text);
  await key(field("Repo to add"), "Enter");
};
const listed = () => [...document.querySelectorAll('ul[aria-labelledby="new-bot-repos"] li')].map((li) => li.textContent);
const options = () => [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
const mergesLine = () => document.querySelector("[data-merges]")?.textContent;
/** The Let fleetd merge switch. */
const mergeSwitch = () => document.querySelector<HTMLButtonElement>('[data-merges] [role="switch"]') ?? undefined;
const mergesSet = () => calls.filter((c) => c.tool === "project_settings_set").map((c) => c.input);
const madeWith = () => calls.filter((c) => c.tool === "project_add" || c.tool === "project_repo_add").map((c) => [c.tool, c.input]);

describe("New bot", () => {
  it("with nothing that runs agents, says so with the way to fix it, and Create stays off", async () => {
    bare = true;
    await render();
    await type(field("Name"), "Field notes");
    expect(document.querySelector("[data-nothing-runs]")?.textContent).toBe("Nothing runs agents yet. Connect a computer");
    expect(button("Create")?.disabled).toBe(true);
    await press(button("Connect a computer"));
    expect(window.location.hash).toBe("#/settings/hub/machines");
    expect(madeWith()).toEqual([]);
  });

  // S7: the owner of a new cloud team was told to ask "an owner or admin" to install GitHub's App, with no button.
  it("offers an owner of a cloud team with no GitHub Connect GitHub right in Add a repo; a member keeps the workspace's words", async () => {
    cloud = true;
    const connectGithub = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal("fleetd", { shell: "web", platform: "linux", system: { hostName: () => Promise.resolve("laptop") }, projects: { pickFolder: () => Promise.resolve(null) }, cloud: { connectGithub } });
    await render();
    await press(document.querySelector('button[aria-label="Add a repo"]'));
    expect(document.querySelector("[data-connect-github]")?.textContent).toBe("GitHub's repos show here once GitHub is connected.Connect GitHub");
    expect(document.body.textContent).not.toContain("an owner or admin");
    await press(button("Connect GitHub"));
    expect(connectGithub).toHaveBeenCalledWith("hub", { back: "/#/projects/add", install: true });
    act(() => closeAddProject());
    act(() => root.unmount());
    role = "member";
    root = createRoot(host);
    await render();
    await press(document.querySelector('button[aria-label="Add a repo"]'));
    expect(button("Connect GitHub")).toBeUndefined();
    expect(document.body.textContent).toContain("an owner or admin installs fleetd's GitHub App");
  });

  it("tells a member with nothing that runs agents who can fix it", async () => {
    bare = true;
    role = "member";
    await render();
    expect(document.querySelector("[data-nothing-runs]")?.textContent).toBe("Nothing runs agents yet. Ask an owner or admin to connect a computer.");
    expect(button("Connect a computer")).toBeUndefined();
  });

  // Performance S5: Create pressed in the ~2 s before the machines were read said nothing that runs agents was online.
  it("Create pressed while the machines are still being looked for waits for them, then makes the bot", async () => {
    looking = () => undefined;
    await render();
    await type(field("Name"), "Trail log");
    await key(field("Name"), "Enter");
    expect(document.querySelector("[data-looking]")?.textContent).toBe("Looking for machines…");
    expect(document.body.textContent).not.toContain("Nothing that runs agents");
    expect(madeWith()).toEqual([]);
    await act(async () => {
      looking?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    expect(madeWith()).toEqual([["project_add", { machineId: "devbox", create: true, title: "Trail log" }]]);
  });

  it("makes a bot with no repo from just a name, in a folder the hub makes", async () => {
    await render();
    expect(document.body.textContent).toContain("None. It works in a folder of its own.");
    await type(field("Name"), "Field notes");
    await key(field("Name"), "Enter");
    expect(madeWith()).toEqual([["project_add", { machineId: "devbox", create: true, title: "Field notes" }]]);
  });

  it("says You merge its PRs by default, and leaves who merges as it is", async () => {
    await render();
    expect(mergesLine()).toBe("Let fleetd mergeYou merge its PRs on GitHub once reviewed and green.");
    await type(field("Name"), "Kite log");
    await key(field("Name"), "Enter");
    expect(madeWith()).toEqual([["project_add", { machineId: "devbox", create: true, title: "Kite log" }]]);
    expect(mergesSet()).toEqual([]);
  });

  it("shows the merge switch's state: a switch named Let fleetd merge, off for a new bot, on once flipped", async () => {
    await render();
    expect(mergeSwitch()?.getAttribute("aria-checked")).toBe("false");
    // Named by its own label, not by the machine row's "On" under it.
    expect(document.querySelector(`label[for="${mergeSwitch()?.id}"]`)?.textContent).toContain("Let fleetd merge");
    await press(mergeSwitch());
    expect(mergeSwitch()?.getAttribute("aria-checked")).toBe("true");
    await press(mergeSwitch());
    expect(mergeSwitch()?.getAttribute("aria-checked")).toBe("false");
  });

  it("lets fleetd merge its PRs from the switch, set on the bot once it is made, and flips back", async () => {
    await render();
    await press(mergeSwitch());
    expect(mergesLine()).toBe("Let fleetd mergefleetd merges its PRs once reviewed and green.");
    await press(mergeSwitch());
    expect(mergesLine()).toContain("You merge its PRs");
    await press(mergeSwitch());
    await type(field("Name"), "Kite log");
    await key(field("Name"), "Enter");
    expect(mergesSet()).toEqual([{ machineId: "devbox", projectId: "p9", merges: "fleetd" }]);
  });

  it("says so when the workspace won't let fleetd merge the bot just made", async () => {
    mergesRefused = true;
    await render();
    await press(mergeSwitch());
    await type(field("Name"), "Kite log");
    await key(field("Name"), "Enter");
    await settle();
    expect(document.body.textContent).toContain("You still merge Kite log's PRs");
    expect(document.body.textContent).toContain("Change it in the bot's Settings › Who merges.");
  });

  it("shows a member the line alone: who merges is an owner's or admin's", async () => {
    role = "member";
    await render();
    expect(mergesLine()).toBe("You merge its PRs on GitHub once reviewed and green.");
    expect(mergeSwitch()).toBeUndefined();
  });

  it("asks for a name only when there is none and no repo to take one from", async () => {
    await render();
    await press(button("Create"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Name it, or add a repo.");
    expect(madeWith()).toEqual([]);
  });

  it("lists several repos, each removable before creating, and adds them to the bot once made", async () => {
    const hub = await render();
    await addRepo("https://github.com/acme/shop");
    await addRepo("/home/w/src/docs");
    await addRepo("acme/api");
    expect(listed()).toEqual(["acme/shop", "~/src/docs", "acme/api"]);
    await press(document.querySelector('button[aria-label="Remove acme/api"]'));
    expect(listed()).toEqual(["acme/shop", "~/src/docs"]);
    // No name: the first repo's, shown as the field's placeholder.
    expect(field("Name").placeholder).toBe("shop");
    await press(button("Create"));
    expect(madeWith()).toEqual([
      ["project_add", { machineId: "devbox", path: "/home/w/src/docs", title: "shop" }],
      ["project_repo_add", { machineId: "devbox", projectId: "p9", url: "acme/shop" }],
    ]);
    expect(document.querySelector('[data-screen="projects.add.cloning"]')).not.toBeNull();
    expect(button("Hide")).toBeDefined();
    // The clone ends: every repo is in, and Done closes it.
    await act(async () => {
      hub({ t: "event", event: { seq: 2, at: AT, type: "project.added", machineId: "devbox", projectId: "p9", summary: "", data: { addId: "a1", created: true, path: "/home/w/src/shop", title: "shop", inspect: { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "", notes: [] } } } });
      await Promise.resolve();
    });
    await settle();
    expect(document.querySelector("h2")?.textContent).toBe("shop is ready");
    await press(button("Done"));
    expect(document.querySelector('[data-screen="projects.add"]')).toBeNull();
  });

  it("adds a repo typed but not yet added when Create is pressed, and refuses one that isn't a repo yet", async () => {
    const hub = await render();
    await press(document.querySelector('button[aria-label="Add a repo"]'));
    await type(field("Repo to add"), "che");
    await press(button("Create"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('"che" isn\'t a repo yet: pick one from the list, or clear the field.');
    expect(madeWith()).toEqual([]);
    // Editing the field takes the refusal away.
    await type(field("Repo to add"), "chec");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await type(field("Repo to add"), "acme/shop");
    await press(button("Create"));
    expect(madeWith()).toEqual([
      ["project_add", { machineId: "devbox", create: true, title: "shop", gitInit: false }],
      ["project_repo_add", { machineId: "devbox", projectId: "p9", url: "acme/shop" }],
    ]);
    await act(async () => {
      hub({ t: "event", event: { seq: 2, at: AT, type: "project.added", machineId: "devbox", projectId: "p9", summary: "", data: { addId: "a1", created: true, path: "/home/w/src/shop", title: "shop", inspect: { ci: { workflows: [], requiredChecks: [] }, merge: { protected: false, rulesets: [] }, leadNeeds: "", notes: [] } } } });
      await Promise.resolve();
    });
    await settle();
    await press(button("Done"));
  });

  it("offers what the hub found on the bot's machine as you type, and Esc closes only the field", async () => {
    await render();
    await press(document.querySelector('button[aria-label="Add a repo"]'));
    await type(field("Repo to add"), "notes");
    expect(options()).toEqual(["notes-cli~/code/notes-cli"]);
    await key(field("Repo to add"), "Escape");
    expect(document.querySelector('input[aria-label="Repo to add"]')).toBeNull();
    expect(document.querySelector('[data-screen="projects.add"]')).not.toBeNull();
  });

  it("won't take a folder that is a bot already, and says which", async () => {
    await render();
    await addRepo(`${ROOT}/old-notes`);
    expect(listed()).toEqual([]);
    expect(document.body.textContent).toContain("is already the bot Old notes");
  });

  it("shows a repo that fails plainly, with Retry, while the bot is made", async () => {
    await render();
    await type(field("Name"), "Shop");
    await addRepo("acme/broken");
    await press(button("Create"));
    const row = document.querySelector('[data-state="failed"]');
    expect(row?.textContent).toContain("gh on the workspace can't see acme/broken. Run gh auth login with an account that can read it.");
    expect(button("Retry")).toBeDefined();
    expect(button("Done")).toBeDefined();
  });

  it("says why a bot wasn't made, and Back keeps the form as it was", async () => {
    await render();
    await type(field("Name"), "Old notes");
    await key(field("Name"), "Enter");
    expect(document.querySelector('[data-screen="projects.add.error"]')?.textContent).toContain("already holds files.");
    await press(button("Back"));
    expect(field("Name").value).toBe("Old notes");
  });

  it("on a machine too old to make a bot's folder, says it needs an update, and takes a folder typed in the field", async () => {
    projectsRoot = undefined;
    await render();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("devbox needs a fleetd update to make a bot with no folder: update fleetd there, or add a folder that's already on devbox.");
    await press(document.querySelector('button[aria-label="Add a repo"]'));
    await type(field("Repo to add"), "/home/w/src/docs");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await press(button("Create"));
    expect(madeWith()).toEqual([["project_add", { machineId: "devbox", path: "/home/w/src/docs", title: "docs" }]]);
  });

  it("refused while hidden, shows why when opened again, and Back keeps what was typed", async () => {
    held = () => undefined;
    await render();
    await type(field("Name"), "Old notes");
    await addRepo("acme/shop");
    await key(field("Name"), "Enter");
    act(() => closeAddProject());
    await act(async () => {
      held?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    // The toast is dismissed: the sidebar's + brings back the refusal, not a blank form.
    act(() => openAddProject());
    await settle();
    expect(document.querySelector('[data-screen="projects.add.error"]')?.textContent).toContain("already holds files.");
    await press(button("Back"));
    expect(field("Name").value).toBe("Old notes");
    expect(listed()).toEqual(["acme/shop"]);
  });

  it("hidden while the bot is made, says so once, and the next New bot is a fresh form", async () => {
    held = () => undefined;
    await render();
    await type(field("Name"), "Field notes");
    await key(field("Name"), "Enter");
    expect(document.querySelector("h2")?.textContent).toBe("Creating Field notes");
    act(() => closeAddProject());
    expect(addUi().open).toBe(false);
    await act(async () => {
      held?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle();
    const toasts = [...document.querySelectorAll("ol > li")].map((t) => t.textContent);
    expect(toasts.filter((t) => t.includes("Field notes"))).toEqual(["Field notes is ready"]);
    act(() => openAddProject());
    await settle();
    expect(document.querySelector("h2")?.textContent).toBe("New bot");
    expect(field("Name").value).toBe("");
  });

  it("takes out the folders listed for one machine when another is picked, and says which", async () => {
    await render();
    await addRepo("/home/w/src/docs");
    await addRepo("acme/shop");
    act(() => pickMachine("buildbox", "devbox"));
    await settle();
    expect(listed()).toEqual(["acme/shop"]);
    expect(document.body.textContent).toContain("Took out ~/src/docs: a folder on devbox, not buildbox.");
    // The same machine again takes nothing out.
    await addRepo("/home/b/src/ci");
    act(() => pickMachine("buildbox", "buildbox"));
    expect(listed()).toEqual(["acme/shop", "~/src/ci"]);
  });

  it("takes out the machine picked and the folders when another hub is picked: they were the old hub's", async () => {
    await render();
    await addRepo("/home/w/src/docs");
    await addRepo("acme/shop");
    act(() => pickMachine("buildbox", "devbox"));
    await addRepo("/home/b/src/ci");
    act(() => pickHub("acme", "Personal", "Acme"));
    await settle();
    expect(listed()).toEqual(["acme/shop"]);
    expect(addUi().machine).toBeUndefined();
    expect(document.body.textContent).toContain("Took out ~/src/ci: a folder on Personal's machines, not Acme's.");
  });

  it("takes a dropped folder as a repo", async () => {
    await render();
    act(() => openAddProject({ text: "/home/w/src/shop" }));
    await settle();
    expect(listed()).toEqual(["~/src/shop"]);
  });
});
