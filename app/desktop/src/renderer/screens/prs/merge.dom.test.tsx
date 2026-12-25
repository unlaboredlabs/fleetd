// @vitest-environment happy-dom
// Merging from the app: a pull request that waits only for you has Merge, on its page and on its card in the chat; one
// press asks the workspace (pr_merge) and it reads as merging. Whoever may not merge it gets the way to it on GitHub, a
// refusal says why, and only who is really at work on it shows as such.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AgentRow, PrGetOutput, PrRow } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { preloadToasts, Toaster } from "../../ui/primitives/Toast";
import { PrCard } from "../chat/blocks/PrCard";
import { PrDetail } from "./PrDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO = "acme/shop";
const url = `https://github.com/${REPO}/pull/31`;
const READY: NonNullable<PrRow["queue"]> = { changeId: "X31", state: "ready", length: 1, heldFor: "person", canMerge: true, mergeRule: "waits for a person: people merge this bot's PRs" };
const row = (queue: PrRow["queue"]): PrRow => ({
  repo: REPO,
  number: 31,
  url,
  title: "Totals in the cart",
  state: "open",
  author: { role: "implementer" },
  review: { state: "approved", done: 1, needed: 1 },
  checks: { state: "passing", passed: 3, failed: 0, pending: 0 },
  council: { verdict: "approved", current: true, short: "Approved", line: "Approved.", round: 1, rounds: 3, lanes: [{ company: "OpenAI", model: "Astra", verdict: "approved" }], findings: [] },
  createdAt: "2026-12-24T10:00:00.000Z",
  updatedAt: "2026-12-24T10:05:00.000Z",
  ...(queue === undefined ? {} : { queue }),
});

let host: HTMLDivElement;
let root: Root;
let calls: { tool: string; input: unknown }[];
let opened: string[];
let queue: PrRow["queue"];
let refuse: { message: string; fix: string } | undefined;
let agents: readonly AgentRow[];

beforeAll(async () => { await preloadToasts(); });
beforeEach(() => {
  calls = [];
  opened = [];
  queue = READY;
  refuse = undefined;
  agents = [];
  vi.stubGlobal("fleetd", { openExternal: (u: string) => (opened.push(u), Promise.resolve({ ok: true })), app: { logError: () => Promise.resolve() } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

const render = async (ui: ReactNode) => {
  let listener: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "pr_merge") {
        if (refuse !== undefined) return Promise.resolve({ ok: false, error: { code: "failed", ...refuse } });
        queue = { changeId: "X31", state: "ready", position: 0, length: 1, askedBy: { personId: "P1", name: "Dana" } };
        return Promise.resolve({ ok: true, output: { asked: true } });
      }
      if (tool === "agents_list") return Promise.resolve({ ok: true, output: { agents, at: "2026-12-24T10:05:00.000Z" } });
      const got: PrGetOutput = { pr: row(queue), body: "", checks: [], history: [], reviews: [], links: { pr: url, checks: `${url}/checks`, files: `${url}/files` } };
      return Promise.resolve({ ok: true, output: tool === "pr_get" ? got : {} });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  act(() =>
    root.render(
      <DataProvider layer={createDataLayer(hub)}>
        <TooltipProvider>
          <Toaster>{ui}</Toaster>
        </TooltipProvider>
      </DataProvider>,
    ),
  );
  act(() => {
    listener(live());
    listener(snapshot(1));
  });
  for (let i = 0; i < 4; i++) await settle();
};

const detail = () => <PrDetail repo={REPO} number={31} row={undefined} nowMs={Date.parse("2026-12-24T10:06:00.000Z")} tab="overview" onTab={() => undefined} onBack={() => undefined} githubSaid={false} />;
const card = () => <PrCard pr={{ kind: "pr", v: 1, repo: REPO, number: 31 } as never} />;
const button = (name: string) => Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name);
const click = async (name: string) => {
  const b = button(name);
  if (b === undefined) throw new Error(`No button: ${name}`);
  act(() => b.click());
  for (let i = 0; i < 4; i++) await settle();
};
const merges = () => calls.filter((c) => c.tool === "pr_merge").map((c) => c.input);

it.each([["its page", detail], ["its card in the chat", card]] as const)("one press on %s merges it", async (_where, ui) => {
  await render(ui());
  await click("Merge");
  expect(merges()).toEqual([{ repo: REPO, number: 31 }]);
  expect(button("Merge")).toBeUndefined();
  expect(host.textContent.toLowerCase()).toContain("merging");
});

it("says why it wasn't merged, and offers it again", async () => {
  refuse = { message: "acme/shop#31 is on hold.", fix: "Take the `hold` label off it on GitHub first." };
  await render(detail());
  await click("Merge");
  expect(document.body.textContent).toContain("Couldn’t merge #31");
  expect(document.body.textContent).toContain("is on hold");
  expect(button("Merge")?.disabled).toBe(false);
});

it.each([
  ["someone who may not merge it", { ...READY, canMerge: undefined }, "Open on GitHub"],
  ["one on hold", { ...READY, canMerge: undefined, heldFor: "hold" }, "Open on GitHub"],
  ["one that needs an approval", { ...READY, canMerge: undefined, heldFor: "approval" }, "Approve on GitHub"],
] as const)("%s has no Merge, but the way to it on GitHub", async (_who, held, way) => {
  const { canMerge: _, ...rest } = held;
  queue = rest;
  await render(detail());
  expect(button("Merge")).toBeUndefined();
  await click(way);
  expect(opened).toEqual([url]);
});

it("says nothing about rules when people simply merge this bot's work", async () => {
  await render(detail());
  expect(host.textContent).not.toContain("Who merges");
});

it("shows at work only who is: no reviewer once it is approved, no one who ended their turn", async () => {
  const agent = (n: number, more: Partial<AgentRow>): AgentRow => ({
    laneId: `t${String(n)}`,
    title: `Agent ${String(n)}`,
    projectRef: { machineId: "m1", projectId: "shop" },
    projectTitle: "Shop",
    role: "implementer",
    status: "working",
    pr: { repo: REPO, number: 31, url, changeId: "X31", state: "ready", reviewsDone: 1, reviewsNeeded: 1 },
    ...more,
  });
  agents = [agent(1, { role: "reviewer" }), agent(2, { status: "idle" })];
  await render(detail());
  expect(host.textContent).not.toContain("At work on it now");
  act(() => root.render(null));
  agents = [...agents, agent(3, {})];
  await render(detail());
  expect(host.textContent).toContain("At work on it now");
  expect(host.textContent).toContain("Agent 3");
  expect(host.textContent).not.toContain("Agent 1");
});
