// @vitest-environment happy-dom
// Settings › Workspace › Usage: the hub's figures as the page writes them (the tiles, a row per person, the No one row,
// a row per bot), the period asked for again when another is picked, on fleetd cloud the computer time and spend, and
// the work that went on on the workspace's key when a person's plan hit its limit or their sign-in was removed, and the
// slowest parts of the app and calls with what each waited on.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SectionTiming, TimingsGetOutput, TimingsReportInput, WorkspaceUsageCounts, WorkspaceUsageOutput } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { Usage } from "./Usage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const H = 3_600_000;
const counts = (c: Partial<WorkspaceUsageCounts>): WorkspaceUsageCounts => ({ agents: 0, agentMs: 0, approvals: 0, failed: 0, merged: 0, messages: 0, orders: 0, ...c });

const answer = (cloud: boolean): WorkspaceUsageOutput => {
  const spend = (cents: number, ms: number) => (cloud ? { spendCents: cents, computerMs: ms } : {});
  return {
    since: "2026-10-28T00:00:00.000Z",
    until: "2026-11-26T12:00:00.000Z",
    now: { running: 3, queued: 2, waiting: 1 },
    total: counts({ orders: 288, merged: 409, messages: 783, agents: 1098, agentMs: 670 * H, approvals: 58, failed: 24, askToMergeMs: 4 * H + 16 * 60_000, ...spend(124_000, 400 * H) }),
    previous: counts({ orders: 288, merged: 440, messages: 700, agents: 1100, agentMs: 680 * H, approvals: 66, failed: 23, askToMergeMs: 4 * H, ...spend(100_000, 380 * H) }),
    members: [
      { person: { personId: "p_maya", name: "Maya Chen" }, role: "owner", counts: counts({ messages: 235, orders: 73, agents: 292, agentMs: 171 * H, merged: 113, approvals: 18, ...spend(31_000, 100 * H) }) },
      { person: { personId: "p_dan", name: "Dan Brooks" }, role: "member", removed: true, counts: counts({ messages: 22, orders: 10, agentMs: 19 * H }) },
    ],
    unattributed: counts({ orders: 31, agents: 122, agentMs: 105 * H, merged: 44 }),
    bots: [{ name: "storefront", projectRef: { machineId: "devbox", projectId: "storefront" }, counts: counts({ orders: 112, agentMs: 261 * H, merged: 153, askToMergeMs: 4 * H + 13 * 60_000, failed: 7 }) }],
    days: [
      { date: "2026-11-25", orders: 12, merged: 12, failed: 1, agentMs: 21 * H },
      { date: "2026-11-26", orders: 5, merged: 2, failed: 0, agentMs: 16 * H },
    ],
    ...(cloud ? { currency: "USD" } : {}),
  };
};

let host: HTMLDivElement;
let root: Root;
let asked: Array<Record<string, unknown>>;
/** The sections the app reported (timings_report), where the test keeps them. */
let reported: SectionTiming[];

beforeEach(() => {
  asked = [];
  reported = [];
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

/**
 * An older hub has no timings_get: it answers not found, as every tool not faked here. `timings` is its answer, or one
 * read anew each time, the hub's timings_report answered then; `held` runs on the app's layer before Usage opens.
 */
async function render(
  cloud: boolean,
  output: WorkspaceUsageOutput = answer(cloud),
  timings?: TimingsGetOutput | (() => TimingsGetOutput),
  held?: (layer: DataLayer) => void,
) {
  let listener: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "workspace_usage") asked.push(input as Record<string, unknown>);
      if (tool === "timings_report" && typeof timings === "function") {
        // Kept a moment after it was sent, once the list has read what was kept before.
        return new Promise((answered) =>
          setTimeout(() => {
            reported.push(...(input as TimingsReportInput).sections);
            answered({ ok: true, output: { kept: 1 } } as never);
          }, 0),
        );
      }
      const faked = tool === "workspace_usage" ? output : tool === "timings_get" ? (typeof timings === "function" ? timings() : timings) : undefined;
      return Promise.resolve(faked !== undefined ? ({ ok: true, output: faked } as never) : ({ ok: false, error: { code: "not_found", message: "not faked" } } as never));
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  held?.(layer);
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <Usage />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4790", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i++) await settle();
}

const tile = (label: string) => host.querySelector(`[role='group'][aria-label='${label}']`)?.textContent ?? "";
const table = (label: string) =>
  [...(host.querySelector(`table[aria-label='${label}']`)?.querySelectorAll("tr") ?? [])].map((tr) => [...tr.children].map((c) => c.textContent.trim()));

it("on fleetd cloud, adds what time on fleetd's computers cost, per person and bot", async () => {
  await render(true);
  expect(tile("Spend")).toBe("Spend$1,240↑ 24%400h on fleetd's computers");
  expect(table("People")[0]).toEqual(["People", "Messages", "Orders", "Computer", "Merged", "Approvals", "Spend"]);
  expect(table("People")[1]).toEqual(["Maya ChenOwner", "235", "73", "100h", "113", "18", "$310"]);
});

it("lists the work that went on on the workspace's key when a plan hit its limit or a sign-in was removed, with its bot and when; none, no list", async () => {
  await render(false, {
    ...answer(false),
    keyFallbacks: [
      { at: "2026-11-26T09:00:00.000Z", person: { personId: "p_maya", name: "Maya Chen" }, projectRef: { machineId: "devbox", projectId: "storefront" }, provider: "claude", text: "Ran on the workspace key: Maya Chen's Claude plan hit its limit." },
      { at: "2026-11-20T12:00:00.000Z", person: { personId: "p_dan", name: "Dan Brooks" }, provider: "google", text: "Ran on the workspace key: Dan Brooks's Google plan hit its limit." },
      { at: "2026-11-19T12:00:00.000Z", person: { personId: "p_dan", name: "Dan Brooks" }, provider: "google", text: "Ran on the workspace key: Dan Brooks's Google sign-in was removed.", why: "signed_out" },
    ],
  });
  const lines = [...host.querySelectorAll("ul[aria-label='Ran on the workspace key'] li")].map((li) => li.textContent);
  expect(lines).toEqual([
    "Maya Chen's Claude plan hit its limit.storefront · 3 hours ago",
    "Dan Brooks's Google plan hit its limit.6 days ago",
    "Dan Brooks's Google sign-in was removed.7 days ago",
  ]);
  expect(host.textContent).toContain("Last 30 days");
  act(() => root.unmount());
  root = createRoot(host);
  await render(false);
  expect(host.querySelector("ul[aria-label='Ran on the workspace key']")).toBeNull();
});
it("folds a long People or Bots table to its five busiest, with Show all", async () => {
  const bot = (n: number) => ({ name: `bot ${String(n)}`, projectRef: { machineId: "devbox", projectId: `b${String(n)}` }, counts: counts({ orders: 10 - n, agentMs: (10 - n) * H }) });
  await render(false, { ...answer(false), bots: [1, 2, 3, 4, 5, 6, 7].map(bot) });
  const names = () => table("Bots").slice(1).map((r) => r[0]);
  expect(names()).toEqual(["bot 1", "bot 2", "bot 3", "bot 4", "bot 5"]);
  // People has three rows (two people, No one): nothing to fold.
  expect(table("People")).toHaveLength(4);
  const more = [...host.querySelectorAll("button")].filter((b) => b.textContent.trim().startsWith("Show all"));
  expect(more.map((b) => b.textContent.trim())).toEqual(["Show all 7"]);
  await act(async () => {
    more[0]?.click();
    await Promise.resolve();
  });
  expect(names()).toEqual(["bot 1", "bot 2", "bot 3", "bot 4", "bot 5", "bot 6", "bot 7"]);
  expect([...host.querySelectorAll("button")].some((b) => b.textContent.trim() === "Show fewer")).toBe(true);
});

it("shows per-lane review cost under Review and hides the section when no reviews ran", async () => {
  await render(false, {
    ...answer(false),
    review: {
      runs: 5,
      agentMs: 36 * 60_000,
      costUsd: 1.85,
      estimated: true,
      lanes: [
        { company: "claude", companyName: "Claude", model: "claude-opus-5-5", modelName: "Opus 5.5", runs: 2, agentMs: 18 * 60_000, inputTokens: 120_000, outputTokens: 8_000, costUsd: 1.1 },
        { company: "google", companyName: "Google Antigravity", model: "gemini-4-neon", modelName: "Gemini 4 Neon", runs: 2, agentMs: 12 * 60_000, inputTokens: 90_000, outputTokens: 6_000, costUsd: 0.45, estimated: true },
        { company: "openai", companyName: "OpenAI", model: "gpt-6.2-sol", modelName: "GPT-6.2 Sol", runs: 1, agentMs: 6 * 60_000, inputTokens: 60_000, outputTokens: 4_000, costUsd: 0.3, estimated: true },
      ],
    },
  });
  expect(table("Review")).toEqual([
    ["Review", "Runs", "Hours", "Tokens", "Cost"],
    ["Opus 5.5Claude", "2", "18m", "128k", "$1.10"],
    ["Gemini 4 NeonGoogle Antigravity", "2", "12m", "96k", "~$0.45"],
    ["GPT-6.2 SolOpenAI", "1", "6m", "64k", "~$0.30"],
  ]);
  expect(host.textContent).toContain("~$1.85 · 5 runs");

  act(() => root.unmount());
  root = createRoot(host);
  await render(false);
  expect(host.querySelector("table[aria-label='Review']")).toBeNull();
});

it("lists the slowest sections and calls with what each waited on; a hub without timings shows no section", async () => {
  // Only the date is held: when each was is read on a minute's clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-26T12:00:30.000Z"));
  const at = "2026-11-26T11:57:00.000Z";
  await render(false, answer(false), {
    budgetMs: 300,
    since: "2026-11-26T08:00:00.000Z",
    counts: [],
    slowest: [
      { what: "section", name: "settings.bot.computer", at, ms: 2400, calls: [{ tool: "project_settings_get", ms: 2390, rid: "k3j2x8" }] },
      {
        what: "call",
        name: "project_settings_get",
        at,
        ms: 2390,
        rid: "k3j2x8",
        waits: { node: 2301, db: 4, other: 85 },
        steps: [{ kind: "node", what: "read project_worktrees", ms: 2301, count: 1 }],
      },
    ],
  });
  const lines = [...host.querySelectorAll("ul[aria-label='Slowest sections and calls'] li")].map((li) => li.textContent);
  expect(lines).toEqual([
    "Bot settings › ComputerWaited for project_settings_get 2.4 s2.4 s · 3 min ago",
    "project_settings_getMachine 2.3 s (read project_worktrees) · Its own work 85 ms2.4 s · 3 min ago",
  ]);
  act(() => root.unmount());
  root = createRoot(host);
  await render(false);
  expect(host.textContent).not.toContain("Slowest sections and calls");
});

it("a section the app still holds is sent as Usage opens, and the list shows it once kept", async () => {
  const kept = (): TimingsGetOutput => ({
    budgetMs: 300,
    since: "2026-11-26T08:00:00.000Z",
    counts: [],
    slowest: reported.map((r) => ({ what: "section", name: r.name, at: "2026-11-26T11:57:00.000Z", ms: r.ms })),
  });
  // A bot's page shown a moment ago, slow: its report would wait 15 s for others to go with it.
  await render(false, answer(false), kept, (layer) => void layer.timings.shown("settings.bot.env", layer.timings.now() - 2400, []));
  expect(reported.map((r) => r.name)).toEqual(["settings.bot.env"]);
  const lines = [...host.querySelectorAll("ul[aria-label='Slowest sections and calls'] li")].map((li) => li.textContent);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("Bot settings › Environment variables");
});
