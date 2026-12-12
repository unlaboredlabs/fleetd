// @vitest-environment happy-dom
// A person's priority on a PR: Mark urgent reaches the workspace as pr_priority, the PR then reads Urgent with its checks
// and reviews still shown, Remove priority sends it back, and a refusal (anyone but a person) leaves it as it was and
// says why.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PrGetOutput, PrRow } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { preloadToasts, Toaster } from "../../ui/primitives/Toast";
import { PrDetail } from "./PrDetail";
import { canPrioritize } from "./words";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO = "acme/storefront";
const QUEUE: NonNullable<PrRow["queue"]> = { changeId: "X233", state: "queued", position: 2, length: 3 };
const ROW: PrRow = {
  repo: REPO,
  number: 233,
  url: `https://github.com/${REPO}/pull/233`,
  title: "Stop charging twice on retry",
  branch: "fix-double-charge",
  state: "open",
  author: { role: "implementer", login: "acme-fleet" },
  review: { state: "pending", done: 0, needed: 1 },
  checks: { state: "pending", passed: 4, failed: 0, pending: 2 },
  createdAt: "2026-12-11T10:00:00.000Z",
  updatedAt: "2026-12-11T10:05:00.000Z",
  queue: QUEUE,
};

let host: HTMLDivElement;
let root: Root;
let calls: { tool: string; input: unknown }[];
let urgent: boolean;
let refuse: { message: string; fix?: string } | undefined;

beforeAll(() => preloadToasts());
beforeEach(() => {
  calls = [];
  urgent = false;
  refuse = undefined;
  vi.stubGlobal("fleetd", { openExternal: () => Promise.resolve({ ok: true }), app: { logError: () => Promise.resolve() } });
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

const got = (): PrGetOutput => ({
  pr: { ...ROW, ...(urgent ? { urgent: true, queue: { ...QUEUE, position: 0 } } : {}) },
  body: "",
  checks: [],
  history: [],
  reviews: [],
  links: { pr: ROW.url, checks: `${ROW.url}/checks`, files: `${ROW.url}/files` },
});

const render = async (detail: () => PrGetOutput = got) => {
  let listener: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "pr_priority") {
        if (refuse !== undefined) return Promise.resolve({ ok: false, error: { code: "forbidden", ...refuse } });
        urgent = (input as { urgent: boolean }).urgent;
        return Promise.resolve({ ok: true, output: { urgent } });
      }
      return Promise.resolve({ ok: true, output: tool === "pr_get" ? detail() : {} });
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
          <Toaster>
            <PrDetail repo={REPO} number={233} row={ROW} nowMs={Date.parse(ROW.updatedAt)} tab="overview" onTab={() => undefined} onBack={() => undefined} githubSaid={false} />
          </Toaster>
        </TooltipProvider>
      </DataProvider>,
    ),
  );
  act(() => {
    listener(live());
    listener(snapshot(1));
  });
  await settle();
  await settle();
};

const priority = () => host.querySelector<HTMLButtonElement>("button[data-priority]");
const press = async () => {
  const b = priority();
  if (b === null) throw new Error("no priority button");
  act(() => b.click());
  await settle();
  await settle();
};

it("marks the PR urgent as pr_priority, shows it, keeps its checks and reviews, and removes it again", async () => {
  await render();
  expect(priority()?.textContent).toBe("Mark urgent");
  expect(host.querySelector("[data-urgent]")).toBeNull();
  expect(host.textContent).toContain("3rd of 3 in line");

  await press();
  expect(calls.filter((c) => c.tool === "pr_priority").map((c) => c.input)).toEqual([{ repo: REPO, number: 233, urgent: true }]);
  expect(host.querySelector("[data-urgent]")?.textContent).toBe("Urgent");
  expect(priority()?.textContent).toBe("Remove priority");
  expect(host.textContent).toContain("1st of 3 in line");
  // Priority changes the order only: what it still needs to pass shows as before.
  const facts = host.querySelector("[aria-label='Summary']")?.textContent ?? "";
  expect(facts).toContain("Checks");
  expect(facts).toContain("Reviews");

  await press();
  expect(calls.filter((c) => c.tool === "pr_priority").map((c) => c.input)).toEqual([
    { repo: REPO, number: 233, urgent: true },
    { repo: REPO, number: 233, urgent: false },
  ]);
  expect(host.querySelector("[data-urgent]")).toBeNull();
  expect(priority()?.textContent).toBe("Mark urgent");
  expect(host.textContent).toContain("3rd of 3 in line");
});

it("leaves the PR as it was and says why when the workspace refuses", async () => {
  refuse = { message: "Only a person may mark a PR urgent." };
  await render();
  await press();
  expect(document.body.textContent).toContain("Only a person may mark a PR urgent.");
  expect(host.querySelector("[data-urgent]")).toBeNull();
  expect(priority()?.textContent).toBe("Mark urgent");
  expect(priority()?.disabled).toBe(false);
});

it("offers priority only on an open PR fleetd is merging, and its removal while it is marked", () => {
  expect(canPrioritize(ROW)).toBe(true);
  expect(canPrioritize({ ...ROW, state: "draft" })).toBe(false);
  expect(canPrioritize({ state: "open" })).toBe(false);
  expect(canPrioritize({ ...ROW, queue: { ...QUEUE, state: "merging" } })).toBe(false);
  expect(canPrioritize({ ...ROW, state: "merged", queue: { ...QUEUE, state: "merged" } })).toBe(false);
  expect(canPrioritize({ ...ROW, state: "draft", urgent: true })).toBe(true);
  expect(canPrioritize({ ...ROW, state: "closed", urgent: true })).toBe(false);
});

it("keeps independent reviewers and GitHub reviews visible together", async () => {
  const lane = { company: "Claude", model: "Opus 5.5", effort: "high" as const };
  const person = { at: ROW.createdAt, text: "Check the zero-stock case.", login: "dana", verdict: "changes_requested" };
  await render(() => ({
    ...got(),
    pr: {
      ...ROW,
      review: { state: "changes_requested", people: 1, done: 1, needed: 2 },
      council: {
        verdict: "reviewing", short: "Reviewing", line: "Review in progress.", round: 1, rounds: 3, findings: [],
        lanes: [{ ...lane, taskId: "T1", verdict: "approved" }, { ...lane, taskId: "T2", verdict: "reviewing" }],
      },
    },
    reviews: [{ ...person, current: true }, { ...person, verdict: "commented", current: false }],
  }));
  expect(host.textContent).toContain("1 of 2 reported");
  expect(host.querySelectorAll('[aria-label^="Opus 5.5 · high:"]')).toHaveLength(2);
  expect(host.textContent).toContain("GitHub reviews");
  expect(host.textContent).toContain("dana on GitHub");
  expect(host.textContent).toContain("an earlier version");
});

it("offers only the choices sent for an incomplete review", async () => {
  await render(() => ({
    ...got(),
    pr: { ...ROW, council: {
      verdict: "needs-you", short: "3 rounds", line: "Review stopped.", round: 3, rounds: 3, findings: [], lanes: [],
      ask: { why: "Review incomplete.", limit: "rounds", choices: [{ id: "round", label: "One more round" }] },
    } },
  }));
  const buttons = host.querySelectorAll('[aria-label="Review limit"] button');
  expect(Array.from(buttons, (b) => b.textContent)).toEqual(["One more round"]);
});
