// @vitest-environment happy-dom
// New screen (D239): the plus at the Agents tab's Screens label opens the picker; it lists the machines that can host the kind picked,
// opens the screen there and goes to its live view; a full machine waits for a slot, and the wait shows in the list
// with Cancel. An Android screen takes an open PR's build: the picker follows it in the hub until the screen is
// yours, or says why it failed. An iPhone (D652) opens on the agents' Mac, its model and OS picked from what the Mac
// reports, and says why where no agents' Mac is joined. The palette's "New screen…" opens the same picker. The
// Screens page's, in a workspace with no bots, says a screen needs one and offers New bot, then the picker for it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, event, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { AgentsPane } from "../agents/AgentsPane";
import { NewScreenHost, openNewScreen } from "./NewScreen";
import { closeAddProject, create, setName, useAddUi } from "../projects/store";
import { commandFor } from "../palette/registry";
import { CallRequest } from "../../../shared/ipc";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const machine = (machineId: string, ready: readonly string[], live = 0) => ({
  machineId,
  name: machineId,
  online: true,
  roles: ["agents", "sessions"],
  maxSessions: 2,
  maxSessionsWhy: "set",
  sessionsLive: live,
  hostsOthers: true,
  hosts: ["browser", "android", "desktop", "mac"].map((host) => ({ host, ready: ready.includes(host), detail: "as tested" })),
});
const MACHINES = [machine("devbox", ["browser", "desktop", "android"]), machine("mac", ["browser", "mac"], 2)];
const pr = (number: number, title: string, state: string) => ({
  repo: "acme/app",
  number,
  url: `https://github.com/acme/app/pull/${String(number)}`,
  title,
  state,
  review: { state: "none", agentVerdicts: 0, blocking: 0 },
  author: { login: "ada" },
  createdAt: AT,
  updatedAt: AT,
});
const PRS = [pr(12, "Swipe to reply", "open"), pr(9, "Old idea", "closed")];
const OPENED = {
  sessionId: "B00000000000000000000000000000001",
  projectRef: project,
  threadId: "screen-1",
  kind: "mac",
  purpose: "Agents' Mac opened by Ada",
  state: "live",
  control: "human",
  startedAt: AT,
  openedBy: { personId: "p_adaadaad", name: "Ada" },
};
const WAIT = { waitId: "W1", projectRef: project, kind: "mac", machineId: "mac", since: AT, ahead: 0 };
// An Android screen with #12's build, past its wait from the answer on.
const OPENING = { ...WAIT, waitId: "W2", kind: "android", machineId: "devbox", stage: "starting", threadId: "screen-2", pr: { repo: "acme/app", number: 12 } };
const MINE = { ...OPENED, sessionId: "B00000000000000000000000000000002", threadId: "screen-2", kind: "android" };
// An iPhone the hub starts in its own time: its row, starting, then the person's screen in its thread.
const IPHONE_STARTING = { ...WAIT, waitId: "W3", kind: "ios", machineId: "studio", stage: "starting", threadId: "screen-3" };
const IPHONE = { ...OPENED, sessionId: "B00000000000000000000000000000003", threadId: "screen-3", kind: "ios", purpose: "iPhone 17 · Ada" };

// A workspace with no bots yet.
const bare = (cursor: number) => {
  const f = snapshot(cursor);
  return f.t === "snapshot" ? { ...f, snapshot: { ...f.snapshot, projects: [] } } : f;
};

let host: HTMLDivElement;
let root: Root | undefined;
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
let calls: { tool: string; input: unknown; timeoutMs?: number | undefined }[] = [];
/** screen_open with a PR fails the way the app's IPC does, before the hub. */
let refuse: string | undefined;
let waits: unknown[] = [];
let sessions: unknown[] = [];
/** pr_list fails this many more times. */
let prsFail = 0;
/** screen_open answers without its session, as a hub that answers before it has the session does. */
let forgets = false;
/** What machine_roles, hub_info and people_list answer. */
let machines: unknown[] = MACHINES;
let info: unknown = {};
const PEOPLE = [
  { personId: "p_anaanaan", name: "Ana", role: "owner", createdAt: AT },
  { personId: "p_bobobobo", name: "Bo", role: "member", createdAt: AT },
];

// happy-dom has no layout: the list's scroller is 600 px tall and each row 50 px, so every row renders.
const heightOf = (el: Element) => {
  if (el.getAttribute("role") === "list") return 600;
  if (el instanceof HTMLElement && el.dataset["index"] !== undefined) return 50;
  return 0;
};
const proto = HTMLElement.prototype;
const realRect = proto.getBoundingClientRect.bind(proto);

beforeEach(() => {
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h ? new DOMRect(0, 0, 400, h) : realRect.call(this);
  });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return heightOf(this); } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 400 });
  vi.stubGlobal("fleetd", { platform: "darwin", fixture: null, hub: { watch: () => Promise.resolve(), input: () => Promise.resolve() }, system: { hostName: () => Promise.resolve("devbox") } });
  host = document.createElement("div");
  document.body.appendChild(host);
  calls = [];
  refuse = undefined;
  prsFail = 0;
  forgets = false;
  waits = [];
  sessions = [];
  machines = MACHINES;
  info = {};
  window.location.hash = "";
});
afterEach(() => {
  act(() => closeAddProject());
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};
/** An event's reads, which the data layer batches every 100 ms. */
const eventSettle = async () => {
  await act(() => new Promise((done) => setTimeout(done, 150)));
  await settle();
};

/** New bot's flow, which the shell's NewBot feeds from the hub. */
function Flow() {
  useAddUi();
  return null;
}

const mount = async (first = snapshot(1)) => {
  const hub: HubApi = {
    call: (tool, input, options) => {
      calls.push({ tool, input, timeoutMs: options?.timeoutMs });
      if (tool === "screen_open" && refuse !== undefined) return Promise.reject(new Error(refuse));
      if (tool === "browser_sessions") return Promise.resolve({ ok: true, output: { sessions, waits, retention: { retentionDays: 30, maxGbPerProject: 20 } } });
      if (tool === "machine_roles") return Promise.resolve({ ok: true, output: { machines } });
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: info });
      if (tool === "people_list") return Promise.resolve({ ok: true, output: { people: PEOPLE, devices: [], invites: [] } });
      if (tool === "pr_list") {
        if (prsFail > 0) {
          prsFail -= 1;
          return Promise.resolve({ ok: false, error: { code: "failed", message: "GitHub can’t be reached" } });
        }
        return Promise.resolve({ ok: true, output: { prs: PRS } });
      }
      if (tool === "screen_open" && (input as { kind?: string }).kind === "ios") {
        waits = [IPHONE_STARTING];
        return Promise.resolve({ ok: true, output: { waiting: IPHONE_STARTING } });
      }
      if (tool === "screen_open" && (input as { pr?: unknown }).pr !== undefined) {
        waits = [OPENING];
        return Promise.resolve({ ok: true, output: { waiting: OPENING } });
      }
      if (tool === "screen_open") {
        const full = (input as { machineId: string }).machineId === "mac" && (input as { kind: string }).kind === "mac";
        if (full) waits = [WAIT];
        else if (forgets) return Promise.resolve({ ok: true, output: {} });
        else sessions = [OPENED];
        return Promise.resolve({ ok: true, output: full ? { waiting: WAIT } : { session: OPENED } });
      }
      if (tool === "screen_end") {
        waits = [];
        return Promise.resolve({ ok: true, output: {} });
      }
      if (tool === "project_add") return Promise.resolve({ ok: true, output: { machineId: "devbox", projectId: "storefront", path: "/srv/storefront" } });
      if (tool === "work_list") return Promise.resolve({ ok: true, output: { scope: { repoKey: "github.com/acme/app", base: "main" }, items: [], recentLandings: [] } });
      return Promise.resolve({ ok: true, output: tool === "agents_list" ? { at: AT, agents: [] } : {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  root = createRoot(host);
  act(() => {
    root?.render(
      <DataProvider layer={layer}>
        <TooltipProvider>
          <AgentsPane project={project} agent={null} />
          <NewScreenHost />
          <Flow />
        </TooltipProvider>
      </DataProvider>,
    );
  });
  act(() => {
    send(live(["browser_sessions", "screen_open"]));
    send(first);
  });
  await settle();
};

/** A button by its words, or by its name when it is an icon alone (the list's plus). */
const button = (words: string) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(words) || b.getAttribute("aria-label") === words);
const picker = () => document.querySelector("[data-screen='sessions.new']");

it("opens a screen on the machine picked, from the plus at Screens, and goes to its live view", async () => {
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  expect(picker()).not.toBeNull();
  // At rest: the title, the tiles, the machine and Open, no explaining lines (W796). The browser's sign-ins are its
  // tile's line; when a screen ends is Open's hover.
  expect(document.querySelector("[role='dialog']")?.hasAttribute("aria-describedby")).toBe(false);
  expect(button("Browser")?.textContent).toBe("BrowserSaved sign-ins");
  act(() => button("Open screen")?.focus());
  expect(document.querySelector("[role='tooltip']")?.textContent).toMatch(/^It ends when you close it or (after \d+ minutes idle|once it sits idle)\.$/u);
  // A browser by default: both machines can host one.
  const machines = () => [...document.querySelectorAll("[role='radiogroup'] label")].map((l) => l.textContent);
  expect(machines().some((m) => m.startsWith("devbox"))).toBe(true);
  // No Mac here offers its simulators: the iPhone says so on its tile, still pickable.
  expect(button("iPhone")?.textContent).toBe("iPhoneNeeds a Mac");
  // The agents' Mac: only the Mac, full, so the picker offers to wait.
  act(() => button("Agents’ Mac")?.click());
  await settle();
  expect(machines()).toEqual(["macFull · 2 of 2 in use"]);
  expect(button("Wait for a slot")).toBeDefined();
  // The desktop: devbox, with room.
  act(() => button("Linux desktop")?.click());
  await settle();
  act(() => button("Open screen")?.click());
  await settle();
  expect(calls.find((c) => c.tool === "screen_open")?.input).toEqual({
    projectRef: { machineId: project.machineId, projectId: project.projectId },
    kind: "linux_desktop",
    machineId: "devbox",
    wait: false,
  });
  expect(picker()).toBeNull();
  expect(window.location.hash).toContain(OPENED.sessionId);
});

it("says the browser opens with the bot's saved sign-ins while the lead's browser is open too", async () => {
  // The lead's browser, live on the bot's machine: no task, no person.
  const { openedBy: _person, ...lead } = { ...OPENED, sessionId: "B00000000000000000000000000000008", threadId: "lead", kind: "browser", control: "agent", purpose: "Lead's browser" };
  sessions = [lead];
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  expect(button("Browser")?.textContent).toBe("BrowserSaved sign-ins");
});

it("opens a screen the hub's answer left out straight into its live view, once the list has it", async () => {
  // A screen of the person's from before, still live: not the one this open made.
  const before = { ...OPENED, sessionId: "B00000000000000000000000000000009", kind: "browser" };
  sessions = [before];
  forgets = true;
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("Open screen")?.click());
  await settle();
  // Still opening: the screen isn't in the list yet.
  expect(picker()).not.toBeNull();
  expect(button("Opening…")).toBeDefined();
  expect(window.location.hash).not.toContain("sessions");
  // Its browser.session event reads the list again, which has it now.
  const made = { ...OPENED, sessionId: "B00000000000000000000000000000003", kind: "browser" };
  sessions = [made, before];
  act(() => send(event(2, "browser.session", { projectRef: project, sessionId: made.sessionId })));
  await eventSettle();
  expect(picker()).toBeNull();
  expect(window.location.hash).toContain(made.sessionId);
});

it("says what is starting once an open is slow, in the footer", async () => {
  forgets = true;
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("Open screen")?.click());
  await settle();
  expect(picker()?.closest("[role='dialog']")?.textContent).not.toContain("Starting the browser…");
  await act(() => new Promise((done) => setTimeout(done, 1_250)));
  expect(document.querySelector("[role='dialog'] [role='status']")?.textContent).toBe("Starting the browser…");
});

it("waits for a slot on a full machine, shows the wait in the list, and cancels it", async () => {
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("Agents’ Mac")?.click());
  await settle();
  act(() => button("Wait for a slot")?.click());
  await settle();
  expect(calls.find((c) => c.tool === "screen_open")?.input).toMatchObject({ kind: "mac", machineId: "mac", wait: true });
  expect(host.textContent).toContain("Agents’ Mac on mac");
  expect(host.textContent).toContain("waiting for a free slot · next in line");
  act(() => button("Cancel")?.click());
  await settle();
  expect(calls.find((c) => c.tool === "screen_end")?.input).toEqual({ waitId: "W1" });
  // Its row fades where it stood (ui/lib/leaving), then goes.
  expect([...host.querySelectorAll("[data-wait]")].filter((w) => w.closest("[data-leaving]") === null)).toEqual([]);
});

/** Picks `label` in the picker's PR select. */
const pickPr = async (label: string) => {
  const trigger = document.querySelector<HTMLElement>("[aria-label^='PR ']");
  if (trigger === null) throw new Error("no PR picker");
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  const options = [...document.querySelectorAll<HTMLElement>("[role='option']")];
  act(() => options.find((o) => o.textContent === label)?.click());
  await settle();
  return options.map((o) => o.textContent);
};

it("installs an open PR's build into an Android screen, following it until the screen is yours", async () => {
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  // Only an Android screen takes one.
  act(() => button("Agents’ Mac")?.click());
  await settle();
  expect(document.querySelector("[aria-label='PR build']")).toBeNull();
  act(() => button("Android")?.click());
  await settle();
  expect(document.querySelector("[aria-label='PR build']")?.textContent).toBe("None");
  // Only open PRs.
  expect(await pickPr("#12 Swipe to reply")).toEqual(["None", "#12 Swipe to reply"]);
  act(() => button("Open screen")?.focus());
  expect(document.querySelector("[role='tooltip']")?.textContent).toMatch(/^#12’s newest CI build goes in first\. It ends when you close it or /u);
  act(() => button("Open screen")?.click());
  await settle();
  const opened = calls.find((c) => c.tool === "screen_open");
  expect(opened?.input).toEqual({
    projectRef: { machineId: project.machineId, projectId: project.projectId },
    kind: "android",
    machineId: "devbox",
    wait: false,
    pr: { repo: "acme/app", number: 12 },
  });
  // The app's calls wait at most 5 minutes (shared/ipc.ts CallRequest): longer is refused before the hub.
  expect(CallRequest.safeParse({ tool: "screen_open", input: {}, timeoutMs: opened?.timeoutMs }).success).toBe(true);
  // It answered at once; the picker follows it as the hub moves it on.
  expect(picker()?.textContent).toContain("Reading #12’s build and starting the screen on devbox…");
  waits = [{ ...OPENING, stage: "installing" }];
  act(() => send(event(2, "screen.wait", { projectRef: project, waitId: "W2", stage: "installing" })));
  await eventSettle();
  expect(picker()?.textContent).toContain("Installing #12’s build on devbox…");
  expect(host.textContent).toContain("installing #12’s build");
  // Yours: the picker goes, and the panel shows its live view.
  waits = [];
  sessions = [MINE];
  act(() => send(event(3, "screen.wait", { projectRef: project, waitId: "W2" })));
  await eventSettle();
  expect(picker()).toBeNull();
  expect(window.location.hash).toContain(MINE.sessionId);
});

it("says why a PR's build didn't open, and clears it when closed", async () => {
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("Android")?.click());
  await settle();
  await pickPr("#12 Swipe to reply");
  act(() => button("Open screen")?.click());
  await settle();
  waits = [{ ...OPENING, stage: "failed", error: "PR #12's build didn't install, so the screen was closed: Failure [INSTALL_FAILED_INVALID_APK]" }];
  act(() => send(event(2, "screen.wait", { projectRef: project, waitId: "W2", stage: "failed" })));
  await eventSettle();
  expect(picker()?.textContent).toContain("It didn’t open.");
  expect(picker()?.textContent).toContain("INSTALL_FAILED_INVALID_APK");
  act(() => button("Close")?.click());
  await settle();
  expect(picker()).toBeNull();
  expect(calls.filter((c) => c.tool === "screen_end").map((c) => c.input)).toEqual([{ waitId: "W2" }]);
});

it("says plainly when the bot's PRs can't be read, and reads them again on Retry", async () => {
  prsFail = 10;
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  // The read asks three times, backing off 1 s and then 2 s: the fake clock runs past those 3 s, which, waited out for
  // real, took 3 of the test's 5 s.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    act(() => button("Android")?.click());
    await act(() => vi.advanceTimersByTimeAsync(5_000));
  } finally {
    vi.useRealTimers();
  }
  await settle();
  expect(picker()?.textContent).toContain("The bot’s PRs couldn’t be read");
  prsFail = 0;
  act(() => button("Retry")?.click());
  await settle();
  expect(picker()?.textContent).not.toContain("couldn’t be read");
  expect(document.querySelector<HTMLButtonElement>("[aria-label='PR build']")?.disabled).toBe(false);
});

it("says so when the call fails before the hub, and can be tried again", async () => {
  await mount();
  refuse = "call: invalid request.";
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("Android")?.click());
  await settle();
  act(() => button("Open screen")?.click());
  await settle();
  expect(picker()?.textContent).toContain("call: invalid request.");
  expect(button("Open screen")?.disabled).toBe(false);
});

it("offers New screen… in the palette for the bot on screen", async () => {
  await mount();
  window.location.hash = `#/project/${project.machineId}/${project.projectId}`;
  const command = commandFor("screen.new");
  expect(command?.enabled?.()).toBe(true);
  act(() => command?.run());
  await settle();
  expect(picker()).not.toBeNull();
});

/** devbox on an older fleetd, whose node.json turned Android off: on once it is updated (no switch here, D574). */
const ANDROID_OFF = [
  {
    ...machine("devbox", ["browser", "desktop"]),
    hosts: ["browser", "android", "desktop", "mac"].map((host) =>
      host === "android"
        ? { host, ready: false, detail: "Android screens are off in node.json", off: "off" }
        : host === "mac"
          ? { host, ready: false, detail: "the Mac screen is the agents' Mac's own", off: "unsupported" }
          : { host, ready: true, detail: "as tested" },
    ),
  },
];

it("says why a kind can't open, with no switch to turn: an admin's one fix is the place that fixes it", async () => {
  machines = ANDROID_OFF;
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  // Each kind that can't open says so in its tile, and stays pickable.
  const tile = (name: string) => button(name);
  expect(tile("Android")?.textContent).toContain("Needs an update");
  expect(tile("Agents’ Mac")?.textContent).toContain("Needs a Mac");
  expect(tile("Android")?.disabled).toBe(false);
  act(() => tile("Agents’ Mac")?.click());
  await settle();
  expect(document.querySelector("[data-off-reason]")?.textContent).toContain("needs a Mac joined as the agents’ Mac");
  expect(button("Add machine")).toBeDefined();
  act(() => tile("Android")?.click());
  await settle();
  expect(document.querySelector("[data-off-reason='update']")?.textContent).toContain("Android emulators are off on devbox until its fleetd is updated.");
  expect(button("Open screen")?.disabled).toBe(true);
  expect(button("Turn on")).toBeUndefined();
  expect(button("Open updates")).toBeDefined();
});

it("tells a member who to ask, with no button", async () => {
  machines = ANDROID_OFF;
  info = { admin: false, me: PEOPLE[1] };
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("Android")?.click());
  await settle();
  const reason = document.querySelector("[data-off-reason='update']");
  expect(reason?.textContent).toContain("Android emulators are off on devbox until its fleetd is updated.");
  expect(reason?.textContent).toContain("Ask Ana to update fleetd on devbox.");
  expect(button("Open updates")).toBeUndefined();
});

it("opens an iPhone on the agents' Mac, on the model and OS picked, and says why without one", async () => {
  const runtime = (v: string) => ({ id: `iOS-${v}`, name: `iOS ${v}` });
  const studio = {
    ...machine("studio", ["mac"]),
    mac: { on: true, ready: true },
    hosts: [
      { host: "mac", ready: true, detail: "as tested" },
      {
        host: "ios",
        ready: true,
        detail: "as tested",
        sims: {
          live: 1,
          max: 2,
          models: [
            { id: "iPhone-Duo", name: "iPhone Duo", family: "foldable", runtimes: [{ id: "iOS-27-2-duo", name: "iOS 27.2" }] },
            { id: "iPhone-17", name: "iPhone 17", family: "iphone", runtimes: [runtime("27.2"), runtime("26.4")] },
          ],
        },
      },
    ],
  };
  machines = [MACHINES[0], studio];
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  expect(button("iPhone")?.textContent).toBe("iPhoneSimulator");
  act(() => button("iPhone")?.click());
  await settle();
  // The Mac with its simulators' slots, then the model and the OS: an iPhone 17 on its newest by default.
  const fields = [...(picker()?.querySelectorAll("[class*='field'] > span:first-child") ?? [])].map((l) => l.textContent);
  expect(fields).toEqual(["Machine", "Model", "OS"]);
  expect(picker()?.textContent).toContain("studio1 of 2 in use");
  expect(document.querySelector("[aria-label='Model']")?.textContent).toBe("iPhone 17");
  expect(document.querySelector("[aria-label='OS']")?.textContent).toBe("iOS 27.2");
  // No PR build on an iPhone.
  expect(document.querySelector("[aria-label='PR build']")).toBeNull();
  act(() => button("Open screen")?.click());
  await settle();
  expect(calls.find((c) => c.tool === "screen_open")?.input).toEqual({
    projectRef: { machineId: project.machineId, projectId: project.projectId },
    kind: "ios",
    machineId: "studio",
    wait: false,
    sim: { model: "iPhone-17", runtime: "iOS-27.2" },
  });
  // Answered at once, its start in the hub's own time (a cold boot takes minutes): the picker follows it, no error.
  expect(picker()?.textContent).toContain("Starting the iPhone on studio…");
  expect(document.querySelector("[role='alert']")).toBeNull();
  // The Mac full meanwhile: still in its line, ahead of agents.
  waits = [{ ...IPHONE_STARTING, stage: "waiting" }];
  act(() => send(event(2, "screen.wait", { projectRef: project, waitId: "W3", stage: "waiting" })));
  await eventSettle();
  expect(picker()?.textContent).toContain("Waiting for a free simulator on studio, ahead of agents…");
  // Theirs: the picker goes, and the panel shows its live view.
  waits = [];
  sessions = [IPHONE];
  act(() => send(event(3, "screen.wait", { projectRef: project, waitId: "W3" })));
  await eventSettle();
  expect(picker()).toBeNull();
  expect(window.location.hash).toContain(IPHONE.sessionId);
});

it("says an iPhone needs the agents' Mac, with its one fix", async () => {
  await mount();
  act(() => button("New screen")?.click());
  await settle();
  act(() => button("iPhone")?.click());
  await settle();
  expect(document.querySelector("[data-off-reason='add']")?.textContent).toContain("iPhone simulators need a Mac: one that runs agents, or one joined as the agents’ Mac.");
  expect(button("Add machine")).toBeDefined();
  expect(document.querySelector("[aria-label='Model']")).toBeNull();
});

it("says a screen needs a bot in a workspace with none, makes one with New bot, then picks its screen", async () => {
  await mount(bare(1));
  act(() => openNewScreen());
  await settle();
  const empty = document.querySelector("[data-screen='sessions.new.nobot']");
  expect(empty?.textContent).toContain("this workspace has none yet");
  expect(picker()).toBeNull();

  // New bot, cancelled: nothing follows, not even once a bot shows up later.
  act(() => button("New bot")?.click());
  await settle();
  expect(document.querySelector("[data-screen='sessions.new.nobot']")).toBeNull();
  act(() => closeAddProject());
  await settle();
  expect(document.querySelector("[data-screen^='sessions.new']")).toBeNull();

  // New bot, made: the picker waits for the hub to list it, then opens for it.
  act(() => openNewScreen());
  await settle();
  act(() => button("New bot")?.click());
  act(() => setName("storefront"));
  act(() => create("devbox"));
  await settle();
  expect(calls.some((c) => c.tool === "project_add")).toBe(true);
  expect(picker()).toBeNull();
  act(() => send(snapshot(2)));
  await eventSettle();
  expect(picker()).not.toBeNull();
  expect(document.querySelector("[aria-label='Bot']")?.textContent).toContain("storefront");
  act(() => button("Cancel")?.click());
  await settle();
  expect(picker()).toBeNull();
});
