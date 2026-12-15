// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AgentRow, Change, ChecklistGetOutput, Decision, PrGetOutput, PrRow, TodoItem } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { AT, live, snapshot } from "../../src/data/fixtures.test-util";
import { AppFrame, FrameTitle, TopBar } from "../../ui";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { forgetViews } from "../panel/Sections";
import { useRoute } from "./navigation";
import { PanelSlot, useProjectPanel, type ProjectPanelState } from "./panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHAT = "#/project/devbox/storefront";

const pr: PrRow = {
  repo: "acme/storefront",
  number: 11,
  url: "https://github.com/acme/storefront/pull/11",
  title: "Receipts show the shop's local time",
  state: "open",
  review: { state: "pending", done: 1, needed: 3 },
  author: { role: "implementer" },
  createdAt: AT,
  updatedAt: AT,
};
const detail: PrGetOutput = { pr, body: "", checks: [], reviews: [], history: [], links: { checks: "", files: "", pr: pr.url } };

// Two projects at work: the one on screen, and checkout, whose reviewer waits on you.
const agentRow = (projectId: string, projectTitle: string, laneId: string, title: string, status: AgentRow["status"] = "working"): AgentRow => ({
  laneId,
  role: laneId === "T41" ? "reviewer" : "implementer",
  status,
  title,
  // The hub says each agent's profile, the workspace's default when its task recorded none.
  profile: "high",
  projectRef: { machineId: "devbox", projectId },
  projectTitle,
  threadRef: { machineId: "devbox", threadId: `s-${laneId}` },
  startedAt: AT,
});
const agents: AgentRow[] = [
  agentRow("checkout", "checkout", "T40", "Move the card form to the payment element"),
  agentRow("checkout", "checkout", "T41", "Review the payment element change", "waiting"),
  agentRow("storefront", "storefront", "T1", "Receipts show the shop's local time"),
  agentRow("storefront", "storefront", "T2", "Check the receipt totals", "waiting"),
  agentRow("storefront", "storefront", "T3", "Review the checkout preview", "idle"),
];

// storefront's train: #11 in CI, #12 next in line.
const change = (n: number, state: Change["state"], position?: number): Change => ({
  changeId: `X${n}`,
  projectRef: { machineId: "devbox", projectId: "storefront" },
  repo: "acme/storefront",
  prNumber: n,
  prUrl: `https://github.com/acme/storefront/pull/${n}`,
  branch: `fleetd/pr-${n}`,
  headSha: "b".repeat(40),
  state,
  reviews: [],
  workstreamId: "W1",
  createdAt: AT,
  updatedAt: AT,
  ...(position === undefined ? {} : { position }),
});
const TRAIN = [change(11, "ci"), change(12, "ready", 0)];
// Two settled questions: one in force, one it replaced.
const decision = (decisionId: string, state: Decision["state"]): Decision => ({
  decisionId,
  key: "api.health.path",
  value: state === "active" ? "/healthz" : "/health",
  scope: { kind: "project", projectRef: { machineId: "devbox", projectId: "storefront" } },
  source: "lead",
  state,
  at: AT,
});

const SWEEP = { version: 1, title: "Dependency sweep", format: "md", by: "the lead", at: AT };
// storefront's PRs as pr_list has them: #11 alone, until a test puts more on the train.
let prRows: PrRow[];
// storefront's chat has no artifacts until a test publishes one.
let artifacts: unknown[];
let files: unknown[];

const ANSWERS: Readonly<Record<string, unknown>> = {
  skills_list: { skills: [] },
  project_asks: { project: { machineId: "devbox", projectId: "storefront" }, asks: [] },
  // One report, as the chat published it.
  artifact_get: { name: "dependency-sweep", artifact: SWEEP, content: "# Sweep", versions: [SWEEP] },
  decisions_list: { decisions: [decision("D2", "active"), decision("D1", "superseded")], orders: [] },
  events_list: { events: [], more: false },
  pr_get: detail,
  pr_files: { files: [], total: 0 },
  agents_list: { at: AT, agents },
  agent_work: { running: true, steps: [] },
  // storefront's repo: its own writer (left out of Elsewhere), a person's claim, and a direct push.
  work_list: {
    scope: { repoKey: "github.com/acme/storefront", base: "main" },
    items: [
      { id: "T1", kind: "task", projectRef: { machineId: "devbox", projectId: "storefront" }, title: "Receipts show the shop's local time", state: "running", keys: [], paths: [], since: AT },
      { id: "C3", kind: "claim", owner: { kind: "human_session", keyId: "k1", label: "laptop" }, title: "Dark mode toggle", state: "active", keys: [], paths: [], since: AT, expiresAt: AT },
    ],
    recentLandings: [{ sha: "a".repeat(40), at: AT, route: "direct_push", subject: "fix: the search box keeps its query", authorEmail: "ada@example.com", covers: [] }],
  },
};

const todo = (id: number, state: TodoItem["state"], text: string, link?: TodoItem["link"]): TodoItem => ({ id, text, state, updatedAt: AT, ...(link === undefined ? {} : { link }) });
const STORE = { machineId: "devbox", projectId: "storefront" };
// The lead's list for storefront: one item each way, linked to its PR and its agent.
let checklist: ChecklistGetOutput;
const listOf = (items: TodoItem[]): ChecklistGetOutput => ({ projectRef: STORE, items, updatedAt: AT });

let host: HTMLDivElement;
let root: Root | undefined;

// The panel's own chunk and its tabs' counts, loaded once up front as the app's first opening would, so each step waits on answers only.
beforeAll(async () => {
  await Promise.all([import("../panel/ProjectPanel"), import("../panel/panes"), import("../panel/counts")]);
  // The skill view loads on use, out of the app's first load: loaded here, it never suspends a test.
  await (await import("../panel/panes")).SkillView.preload();
});

/** happy-dom's window size, which its media queries follow. */
const viewport = (width: number) =>
  (window as unknown as { happyDOM: { setViewport: (v: { width: number; height: number }) => void } }).happyDOM.setViewport({ width, height: 900 });

// happy-dom has no layout: the lists are 400 px tall and a row 56 px, so the rows on screen render.
const heightOf = (el: Element): number => (el.getAttribute("role") === "list" ? 400 : el instanceof HTMLElement && el.dataset["index"] !== undefined ? 56 : 0);

beforeEach(() => {
  const proto = HTMLElement.prototype;
  const rect = proto.getBoundingClientRect.bind(proto);
  vi.spyOn(proto, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const h = heightOf(this);
    return h > 0 ? new DOMRect(0, 0, 400, h) : rect.call(this);
  });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: function (this: HTMLElement) { return heightOf(this); } });
  vi.stubGlobal("fleetd", { platform: "darwin", fixture: null });
  window.localStorage.clear();
  forgetViews();
  prRows = [pr];
  artifacts = [];
  files = [];
  checklist = listOf([
    todo(1, "done", "Receipts in the shop's time zone", { pr: "https://github.com/acme/storefront/pull/11" }),
    todo(2, "doing", "Dark mode", { taskId: "T1" }),
    todo(3, "todo", "Release notes"),
  ]);
  viewport(1400);
  window.location.hash = CHAT;
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  unmount();
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The chat's pill, as ChatScreen draws it: the panel's toggle. */
function Pill({ panel }: { panel: ProjectPanelState }) {
  return (
    <FrameTitle
      glass
      title="storefront"
      press={{ onPress: panel.toggle, pressed: panel.shown, label: "storefront", tip: "Agents, PRs and checklist", opens: "panel", controls: "project-panel" }}
    />
  );
}

/** The panel in the frame, as the shell holds it. */
function Harness() {
  const panel = useProjectPanel(useRoute());
  return (
    <TooltipProvider>
      <AppFrame topBar={<TopBar />} aside={panel.shown ? <PanelSlot panel={panel} sidebarPx={240} /> : undefined} asideOpen={panel.open}>
        <Pill panel={panel} />
        <p>chat</p>
      </AppFrame>
    </TooltipProvider>
  );
}

let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;

/** The panel's frame on a hub that answers at once: a launch of the app. Without `online`, the hub is out of reach. */
const mount = async ({ online = true, features }: { online?: boolean; features?: readonly string[] } = {}) => {
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "changes_list") {
        const state = (input as { state?: string }).state;
        return Promise.resolve({ ok: true, output: { changes: TRAIN.filter((c) => c.state === state) } });
      }
      if (tool === "artifacts_list") return Promise.resolve({ ok: true, output: { artifacts, files } });
      if (tool === "pr_list") return Promise.resolve({ ok: true, output: { at: AT, prs: prRows } });
      return Promise.resolve({ ok: true, output: tool === "checklist_get" ? checklist : (ANSWERS[tool] ?? {}) });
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
        <Harness />
      </DataProvider>,
    );
  });
  if (online) connect(features);
  await settle();
};

const connect = (features?: readonly string[]) =>
  act(() => {
    send(live(features));
    send(snapshot(1));
  });

function unmount() {
  act(() => root?.unmount());
  root = undefined;
}

/** Lets the panel's chunk load and the hub's answers land. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
};

const panel = () => host.querySelector("aside[aria-label='Bot panel']");
/** The row of sections' tabs. */
const outer = () => [...(panel()?.querySelectorAll<HTMLElement>("[role='tab'][data-section]") ?? [])];
const go = async (hash: string) => {
  act(() => {
    window.location.hash = hash;
  });
  await settle();
};

it("never shows Artifacts from a hub that doesn't serve them, whatever the bot has", async () => {
  artifacts = [{ name: "dependency-sweep", newest: SWEEP }];
  await mount();
  expect(outer().map((tab) => tab.dataset["section"])).toEqual(["agents", "shipping", "plan", "history"]);
});

it("counts the bot's working, waiting and idle rows, but not the other bots' agents", async () => {
  await mount();
  await go(`${CHAT}/agents`);
  expect(panel()?.querySelectorAll('[data-screen="agents"] a[data-role]')).toHaveLength(3);
  expect(panel()?.querySelector('[data-section="agents"]')?.textContent).toBe("Agents3");
});

it("shows Agents with no screens from a hub that doesn't serve browser sessions, and opens Agents for a link to them", async () => {
  await mount();
  await go(`${CHAT}/agents`);
  expect(panel()?.querySelector("[role='list']")?.textContent).not.toContain("Screens");
  // What the tab is, is its hover's, and the hover says only what this hub serves.
  act(() => panel()?.querySelector<HTMLElement>("[role='tab'][data-section='agents']")?.focus());
  expect(document.querySelector("[role='tooltip']")?.textContent).toBe("The AI workers on this bot, and what each is doing right now.");
  await go(`${CHAT}/sessions`);
  expect(panel()?.querySelector("[data-screen='agents']")).not.toBeNull();
  expect(panel()?.querySelector("[data-screen^='sessions']")).toBeNull();
});
