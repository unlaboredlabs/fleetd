// @vitest-environment happy-dom
// The panel's agents as the app routes to them: one list under its orders' titles with the project's screens under
// them, each row a link to the same route chat, Status and the palette open, and that route opening the agent's live
// view, whose PR opens in the PRs tab.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRow } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, card, live, project, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { parseHash, panelRoute, toHash } from "../shell/routes";
import { AgentsPane } from "./AgentsPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHAT = "#/project/devbox/storefront";

/** The agents' titles as the lead and the hub write them: plain outcomes, a review by what it checks. */
const TITLES: Readonly<Record<string, string>> = { T1: "Dark mode follows the system", T2: "Checking: Receipts in the store's zone", T3: "Find where receipts format dates" };

const row = (laneId: string, status: AgentRow["status"], workstreamId: string, more: Partial<AgentRow> = {}): AgentRow => ({
  laneId,
  role: "implementer",
  status,
  title: TITLES[laneId] ?? "An agent",
  taskId: laneId,
  projectRef: project,
  projectTitle: "storefront",
  workstreamId,
  ...more,
});

const PR = { changeId: "X12", repo: "acme/storefront", number: 12, url: "https://github.com/acme/storefront/pull/12", state: "ci" as const, reviewsDone: 0, reviewsNeeded: 1 };
const AGENTS = [
  row("lead:devbox/storefront", "working", "W1", { role: "lead", title: "Lead" }),
  row("T1", "working", "W1", { branch: "fleetd/T1-dark-mode", threadRef: { machineId: "devbox", threadId: "s-T1" } }),
  row("T2", "working", "W2", { pr: PR, role: "reviewer" }),
  row("T3", "waiting", "W2", { role: "reader" }),
];

/** T9, an agent that has ended: the record the workspace kept of it. */
const ENDED = {
  attempt: 1,
  createdAt: "2026-10-17T10:00:00.000Z",
  startedAt: "2026-10-17T10:00:00.000Z",
  endedAt: "2026-10-17T10:12:40.000Z",
  kind: "write",
  projectRef: project,
  prompt: "p",
  state: "done",
  taskId: "T9",
  title: "Dark mode follows the system",
  workstreamId: "W1",
  threadRef: { machineId: "devbox", threadId: "s-T9" },
  result: {
    at: "2026-10-17T10:12:40.000Z",
    status: "done",
    tail: "Dark mode follows the system now.",
    files: [
      { path: "src/theme.ts", additions: 12, deletions: 3 },
      { path: "src/screens/Settings.tsx", additions: 4, deletions: 0 },
    ],
    commits: [{ sha: "a1b2c3d", subject: "Follow the system's dark mode" }],
  },
};

/** T8, a reader whose report shows the file it put in the chat (chat_file), split by the hub as a lead message is. */
const FILE_WORDS = "Made the invoice.";
const FILE_FENCE = '```fleetd-block\n{"v":1,"kind":"file","attachmentId":"F66"}\n```';
const FILE_TAIL = `${FILE_WORDS}\n\n${FILE_FENCE}`;
const WITH_FILE = {
  ...ENDED,
  kind: "read",
  taskId: "T8",
  title: "Make the invoice",
  result: {
    at: "2026-10-17T10:12:40.000Z",
    status: "done",
    tail: FILE_TAIL,
    parts: [
      { start: 0, end: FILE_WORDS.length },
      {
        start: FILE_TAIL.indexOf("```"),
        end: FILE_TAIL.length,
        block: { v: 1, kind: "file", attachmentId: "F66", name: "invoice.pdf", mime: "application/pdf", bytes: 2048 },
      },
    ],
  },
};

/** Live work on the same repo from another project, for Also on this repo; none unless a test sets it. */
let elsewhere: unknown[] = [];

const answer = (tool: string, input?: unknown): unknown => {
  switch (tool) {
    case "orders_board":
      return { at: AT, trains: [], orders: [card("W1", { title: "Dark mode" }), card("W2", { title: "Receipts in the store's zone" })] };
    case "agents_list":
      return { at: AT, agents: AGENTS };
    case "browser_sessions":
      return { sessions: [], waits: [], retention: { retentionDays: 30, maxGbPerProject: 20 } };
    case "steer_send":
      return {
        id: "S1",
        by: { kind: "human", keyName: "desk" },
        mode: "now",
        queuedAt: AT,
        runId: "r1",
        stage: "queued",
        target: { taskId: "T1" },
        text: "use the store's zone",
        thread: { machineId: "devbox", threadId: "s-T1" },
        workstreamId: "W1",
      };
    case "task_get": {
      // T9 and T8 have ended; the others are still at work, as a stop's first read finds them.
      const id = (input as { taskId?: string } | undefined)?.taskId;
      return { task: id === "T9" ? ENDED : id === "T8" ? WITH_FILE : { ...ENDED, taskId: "T1", state: "running", result: undefined } };
    }
    case "order_get":
      return { order: card("W1", { title: "Dark mode" }), doneLanes: [], requests: [] };
    case "agent_work":
      return {
        steps: [
          { kind: "action", id: "i1", at: AT, action: { at: AT, kind: "file_change", status: "completed", failed: false, summary: "src/theme.ts" } },
          { kind: "message", id: "m1", at: AT, role: "assistant", text: "Dark mode follows the system now." },
        ],
        running: false,
      };
    case "work_list":
      return { scope: { repoKey: "github.com/acme/storefront", base: "main" }, items: elsewhere, recentLandings: [] };
    default:
      return {};
  }
};

// happy-dom has no layout: the lists' scroller is 600 px tall and each row 50 px, so every row renders.
const heightOf = (el: Element) => {
  if (el.getAttribute("role") === "list") return 600;
  if (el instanceof HTMLElement && el.dataset["index"] !== undefined) return 50;
  return 0;
};
const proto = HTMLElement.prototype;
const realRect = proto.getBoundingClientRect.bind(proto);

let host: HTMLDivElement;
let root: Root | undefined;
const copy = vi.fn((_text: string) => Promise.resolve());

beforeEach(() => {
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h ? new DOMRect(0, 0, 400, h) : realRect.call(this);
  });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return heightOf(this); } });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 400 });
  vi.stubGlobal("fleetd", { platform: "darwin", fixture: null, openExternal: vi.fn(), copy });
  window.localStorage.clear();
  window.location.hash = `${CHAT}/agents`;
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  vi.useRealTimers();
  elsewhere = [];
  calls = [];
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

/** The pane at the agent the window's hash names, as the panel mounts it. */
function Harness() {
  const screen = parseHash(window.location.hash);
  const panel = screen.id === "project" ? screen.panel : null;
  return (
    <TooltipProvider>
      <AgentsPane project={project} agent={panel?.tab === "agents" ? panel.agent : null} at={panel?.tab === "sessions" ? "screens" : null} />
    </TooltipProvider>
  );
}

/** The hub's frames to the mounted pane. */
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
/** The tools the pane called, with their input. */
let calls: { tool: string; input: unknown }[] = [];

const mount = async (features?: readonly string[]) => {
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      return Promise.resolve({ ok: true, output: answer(tool, input) });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  const render = () => {
    root?.render(
      <DataProvider layer={layer}>
        <Harness />
      </DataProvider>,
    );
  };
  root = createRoot(host);
  act(render);
  act(() => {
    send(live(features));
    send(snapshot(1));
  });
  await settle();
  return async (hash: string) => {
    act(() => {
      window.location.hash = hash;
      render();
    });
    await settle();
  };
};

it("lists the bot's agents under their orders' titles, the order waiting on you first, without the lead", async () => {
  await mount();
  const list = host.querySelector("[data-screen='agents']");
  const lines = [...(list?.querySelectorAll("[aria-label='Agents'] a, [aria-label='Agents'] [data-group-label]") ?? [])].map((el) =>
    el.tagName === "A" ? el.getAttribute("data-state") : el.textContent,
  );
  expect(lines).toEqual(["Receipts in the store's zone2", "waiting", "working", "Dark mode1", "working"]);
  expect(list?.querySelector("[role='img'][aria-label='needs you']")).not.toBeNull();
});

it("is the list alone: no sentence above it, no tabs or switches of its own, and no counts line", async () => {
  await mount(["browser_sessions", "screen_open"]);
  const pane = host.querySelector("[data-screen='agents']");
  expect(pane?.querySelectorAll("[role='tab'], [role='tablist'], [role='radio'], [role='radiogroup'], [role='switch'], select")).toHaveLength(0);
  expect(pane?.firstElementChild?.querySelector("[aria-label='Agents']")).not.toBeNull();
  expect(pane?.textContent).not.toMatch(/All bots|This bot|\d+ working|max \d/u);
});

it("puts the bot's screens under its agents where the hub serves them, All screens and New screen at their label", async () => {
  const go = await mount(["browser_sessions", "screen_open"]);
  const labels = () => [...host.querySelectorAll("[data-group-label]")].map((el) => el.textContent);
  expect(labels()).toEqual(["Receipts in the store's zone2", "Dark mode1", "Screens"]);
  const screens = [...host.querySelectorAll("[data-group-label]")].at(-1);
  expect([...(screens?.querySelectorAll("button") ?? [])].map((b) => b.getAttribute("aria-label"))).toEqual(["All screens", "New screen"]);
  // The old Screens tab's route, and the palette's Go to Screens, open the same list at them.
  await go(`${CHAT}/sessions`);
  expect(host.querySelector("[data-screen='sessions'] [aria-label='Agents']")).not.toBeNull();
  expect(labels()).toContain("Screens");
  act(() => screens?.querySelector<HTMLButtonElement>("button[aria-label='All screens']")?.click());
  expect(window.location.hash).toBe("#/screens");
});

it("has no Screens group on a hub that doesn't serve them", async () => {
  await mount();
  expect([...host.querySelectorAll("[data-group-label]")].map((el) => el.textContent)).toEqual(["Receipts in the store's zone2", "Dark mode1"]);
});

it("keeps ids, branches and PR numbers out of its rows: an agent's role and where its work is are its hover", async () => {
  await mount();
  const list = host.querySelector("[data-screen='agents']");
  expect(list?.textContent).not.toMatch(/\b[WTXPCDSQ]\d+\b/u);
  expect(list?.textContent).not.toMatch(/dark-mode|#12|in CI/u);
  const row = [...host.querySelectorAll<HTMLAnchorElement>("[data-screen='agents'] a")].find((a) => a.textContent.includes("Checking: Receipts"));
  act(() => row?.focus());
  await settle();
  expect(document.querySelector("[role='tooltip']")?.textContent).toBe("reviewer · #12 in CI");
});

it("links each row to the agent's panel route, which opens its live view with its order and its PR", async () => {
  const go = await mount();
  const link = [...host.querySelectorAll<HTMLAnchorElement>("[data-screen='agents'] a")].find((a) => a.textContent.includes("Checking: Receipts"));
  const href = toHash(panelRoute(project, { tab: "agents", agent: "T2" }));
  expect(href).toBe(`${CHAT}/agents/T2`);
  expect(link?.getAttribute("href")).toBe(href);

  await go(href);
  const work = host.querySelector("[data-screen='agents.work']");
  expect(work?.querySelector("h2")?.textContent).toBe("Checking: Receipts in the store's zone");
  expect(work?.textContent).toContain("Receipts in the store's zone");
  expect(work?.textContent).toContain("working");
  const prButton = [...(work?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "PR #12 · in CI");
  act(() => prButton?.click());
  expect(window.location.hash).toBe(toHash(panelRoute(project, { tab: "prs", pr: { repo: "acme/storefront", number: 12 } })));
});

it("a row's right-click menu opens the agent, copies its branch, and Steer opens it with the cursor in its box", async () => {
  const go = await mount();
  const link = [...host.querySelectorAll<HTMLAnchorElement>("[data-screen='agents'] a")].find((a) => a.textContent.includes("Dark mode follows"));
  if (link === undefined) throw new Error("no row");
  const choose = async (label: string) => {
    // A right-click focuses the row, as Chromium's mousedown does, so the menu has it to hand focus back to.
    link.focus();
    act(() => {
      link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    expect([...document.querySelectorAll("[role='menuitem']")].map((i) => i.textContent)).toEqual(["Open", "Steer", "Copy branch"]);
    const item = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((i) => i.textContent === label);
    act(() => item?.click());
    await act(() => Promise.resolve());
    // The closed menu hands focus back a timer later (Radix's FocusScope); landing after the box's, it took the cursor.
    await vi.waitFor(() => expect(document.activeElement).toBe(link));
  };
  await choose("Copy branch");
  expect(copy).toHaveBeenCalledWith("fleetd/T1-dark-mode");
  await choose("Steer");
  const href = toHash(panelRoute(project, { tab: "agents", agent: "T1" }));
  expect(window.location.hash).toBe(href);
  await go(href);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Steer this agent");
});

it("steers in one pill with no line under it, ⌘↩ in Send's hover, and Stop ends the agent at once", async () => {
  const go = await mount();
  await go(toHash(panelRoute(project, { tab: "agents", agent: "T1" })));
  const work = host.querySelector("[data-screen='agents.work']");
  const box = work?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Steer this agent']");
  if (!box) throw new Error("no steer box");
  // The box is all there is: no sentence under it on how steering works.
  expect(work?.textContent).not.toMatch(/Goes straight|lead is told|stops its current step/u);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "use the store's zone");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const sendKey = work?.querySelector<HTMLButtonElement>("button[aria-label='Send the steer']");
  act(() => sendKey?.focus());
  await settle();
  expect(document.querySelector("[role='tooltip']")?.textContent).toBe("Send at its next step · ⌘↩ stops its current step");
  // ⌘Enter still sends it now, stopping its step.
  act(() => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
  });
  await settle();
  expect(calls.find((c) => c.tool === "steer_send")?.input).toMatchObject({ target: { taskId: "T1" }, text: "use the store's zone", mode: "now" });

  // Stop: no ask, the agent shows stopped at once.
  const stop = [...(work?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Stop");
  act(() => stop?.click());
  await settle();
  expect(calls.filter((c) => c.tool === "task_stop").map((c) => c.input)).toEqual([{ taskId: "T1" }]);
  expect(document.querySelector("[role='dialog'], [role='alertdialog']")).toBeNull();
  expect(host.querySelector("[data-screen='agents.work'] h2")?.textContent).toBe("Stopped");
});

it("stops an agent with no thread yet too: Stop needs no steer box", async () => {
  const go = await mount();
  await go(toHash(panelRoute(project, { tab: "agents", agent: "T2" })));
  expect(host.querySelector("textarea[aria-label='Steer this agent']")).toBeNull();
  const stop = [...host.querySelectorAll<HTMLButtonElement>("[data-screen='agents.work'] button")].find((b) => b.textContent === "Stop");
  act(() => stop?.click());
  await settle();
  expect(calls.filter((c) => c.tool === "task_stop").map((c) => c.input)).toEqual([{ taskId: "T2" }]);
});

it("a row with no steer box yet has no Steer, so no box takes the cursor later", async () => {
  await mount();
  const link = [...host.querySelectorAll<HTMLAnchorElement>("[data-screen='agents'] a")].find((a) => a.textContent.includes("Checking: Receipts"));
  if (link === undefined) throw new Error("no row");
  act(() => {
    link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
  expect([...document.querySelectorAll("[role='menuitem']")].map((i) => i.textContent)).toEqual(["Open"]);
});

it("folding Also on this repo hides its rows at once, with no leaving fade", async () => {
  const web = { machineId: "devbox", projectId: "web" };
  elsewhere = [{ id: "T7", kind: "task", title: "Checkout in one step", state: "running", keys: [], paths: [], since: AT, projectRef: web, taskId: "T7" }];
  await mount();
  const fold = host.querySelector<HTMLButtonElement>("button[aria-expanded]");
  expect(fold?.textContent).toBe("Also on this repo1");
  expect(host.querySelector("[data-elsewhere]")).toBeNull();
  act(() => fold?.click());
  expect(host.querySelector("[data-elsewhere='T7']")).not.toBeNull();
  act(() => fold?.click());
  expect(host.querySelector("[data-elsewhere]")).toBeNull();
  expect(host.querySelector("[data-leaving]")).toBeNull();
});

it("holds an agent's line through a burst of tool calls under 100 ms each, then settles on the latest at once", async () => {
  await mount();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  const at = () => new Date().toISOString();
  const frame = (activity?: { kind: "command"; text: string }) => {
    send({ t: "live", frame: { at: at(), full: false, lanes: [{ laneId: "T1", status: "working", ...(activity === undefined ? {} : { activity: { activity, since: at() } }) }] } });
  };
  const row = () => [...host.querySelectorAll<HTMLAnchorElement>("[data-screen='agents'] a")].find((a) => a.textContent.includes("Dark mode follows"));
  // What the row shows: its line, and its glyph's state (thinking walks its ring, a tool's work is grain).
  const shown = () => `${row()?.querySelector("[role='img']")?.getAttribute("aria-label") ?? ""} | ${row()?.lastElementChild?.textContent ?? ""}`;
  const seen: string[] = [shown()];
  const step = (ms: number) => {
    for (let t = 0; t < ms; t += 10) {
      act(() => {
        vi.advanceTimersByTime(10);
      });
      if (shown() !== seen.at(-1)) seen.push(shown());
    }
  };
  // Three seconds of tool calls of 60 ms each, 20 ms of thinking between them, each a different command.
  for (let i = 0; i < 37; i++) {
    act(() => frame({ kind: "command", text: `rg -n step${String(i)} src` }));
    step(60);
    act(() => frame());
    step(20);
  }
  expect(seen.length - 1).toBeLessThanOrEqual(4);
  expect(seen.every((s) => s.length > " | ".length)).toBe(true);
  // A long one after the burst shows within a second, and the line ends on the true latest state.
  act(() => frame({ kind: "command", text: "pnpm test" }));
  step(1000);
  expect(shown()).toMatch(/running the tests$/u);
  act(() => frame());
  step(2000);
  expect(shown()).toBe("thinking | thinking");
});

it("shows a file an agent put in its report as its card, not \"Couldn't show this\"", async () => {
  const go = await mount();
  await go(toHash(panelRoute(project, { tab: "agents", agent: "T8" })));
  const report = host.querySelector("[data-screen='agents.work.finished'] [aria-label='Report']");
  if (report === null) throw new Error("no report");
  expect(report.textContent).toContain(FILE_WORDS);
  const card = report.querySelector("[data-block='file']");
  expect(card?.textContent ?? "no file card").toContain("invoice.pdf");
  expect(report.querySelector("[data-unshown]")).toBeNull();
  expect(report.textContent).not.toContain("Couldn't show this");
  expect(report.textContent).not.toContain("attachmentId");
});

it("keeps an agent's page after it ends: how it ended and ran, its report, files, commits and steps, read-only", async () => {
  const go = await mount();
  await go(toHash(panelRoute(project, { tab: "agents", agent: "T9" })));
  const page = host.querySelector("[data-screen='agents.work.finished']");
  if (page === null) throw new Error("no finished page");
  const text = page.textContent;
  expect(text).toContain("Finished");
  expect(text).toContain("ran 12m 40s");
  expect(text).toContain("Dark mode");
  expect(page.querySelector("[aria-label='Report']")?.textContent).toContain("Dark mode follows the system now.");
  // Files by name, their folder quiet after, their lines; with no PR there is no diff to open.
  const files = page.querySelector("[aria-label='Files changed']");
  expect(files?.textContent).toContain("Files changed2 · +16 \u22123");
  expect(files?.textContent).toContain("theme.ts");
  expect(files?.querySelector("button")).toBeNull();
  expect(page.querySelector("[aria-label='Commits']")?.textContent).toContain("a1b2c3dFollow the system's dark mode");
  // Its steps read from the workspace's copy; its last words are the report, not said twice. Nothing to steer or stop.
  const steps = page.querySelector("[aria-label='Steps']")?.textContent ?? "";
  // In plain words (the labeller): the file's name, its path on a click.
  expect(steps).toContain("Edited theme.ts");
  expect(steps).not.toContain("Dark mode follows the system now.");
  expect(calls.find((c) => c.tool === "agent_work")?.input).toMatchObject({ machineId: "devbox", threadId: "s-T9" });
  expect(page.querySelector("textarea")).toBeNull();
  expect([...page.querySelectorAll("button")].some((b) => b.textContent === "Stop")).toBe(false);
});
