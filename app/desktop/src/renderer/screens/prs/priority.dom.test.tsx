// @vitest-environment happy-dom
// A person's priority on a PR: Mark urgent reaches the workspace as pr_priority, the PR then reads Urgent with its checks
// and reviews still shown, Remove priority sends it back, and a refusal (anyone but a person) leaves it as it was and
// says why.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PrGetOutput, PrRow, ReviewAssignment } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { preloadDialog } from "../../ui/primitives/Dialog";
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

beforeAll(async () => { await Promise.all([preloadToasts(), preloadDialog()]); });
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

const render = async (detail: () => PrGetOutput = got, amend?: () => void) => {
  let listener: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "review_amend") {
        amend?.();
        if (refuse !== undefined) return Promise.resolve({ ok: false, error: { code: "invalid", ...refuse } });
        return Promise.resolve({ ok: true, output: { next: "Fresh review required." } });
      }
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
  expect(host.textContent).not.toContain("Change reviewers");
});

const assignment: ReviewAssignment = {
  revision: "first",
  headSha: "a".repeat(40),
  reviewers: [{ model: "private/archived", effort: "max" }, { model: "gpt-6.3-astra", effort: "high", mandate: "required" }],
  models: [{ id: "gpt-6.3-astra", name: "Astra", company: "openai", defaultEffort: "medium", efforts: ["medium", "high"], speeds: ["fast"] }],
};
const reviewed = (reviewAssignment = assignment): PrGetOutput => ({
  ...got(), reviewAssignment,
  pr: { ...ROW, council: {
    verdict: "reviewing", short: "Reviewing", line: "Review in progress.", round: 1, rounds: 3, lanes: [],
    findings: [{ bucket: "must", state: "open", claim: "Retry charges twice.", by: "Astra" }],
  } },
});

function button(name: string) {
  const found = Array.from(document.querySelectorAll("button")).find((item) => (item.getAttribute("aria-label") ?? item.textContent) === name);
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}
async function click(name: string) {
  act(() => button(name).click());
  await settle();
  await settle();
}

it("discards edits on cancel and confirms only the exact reviewers for this PR and revision", async () => {
  let current = assignment;
  const reviewers = [{ model: "gpt-6.3-astra", effort: "high" as const }];
  await render(() => reviewed(current), () => { current = { ...assignment, revision: "second", reviewers }; });
  await click("Change reviewers");
  expect(document.body.textContent).toContain("A fresh review will be required.");
  expect(button("Confirm change").disabled).toBe(true);
  await click("Remove private/archived · max");
  expect(button("Confirm change").disabled).toBe(false);
  expect(document.querySelector('[aria-label^="Remove Astra"]')).toBeNull();
  await click("Cancel");
  expect(calls.some((call) => call.tool === "review_amend")).toBe(false);
  await click("Change reviewers");
  expect(button("Reviewer 1: private/archived · max").textContent).toBe("private/archived · max");
  await click("Remove private/archived · max");
  await click("Confirm change");
  expect(calls.filter((call) => call.tool === "review_amend").map((call) => call.input)).toEqual([
    { repo: REPO, number: 233, revision: "first", headSha: assignment.headSha, reviewers, confirm: true },
  ]);
  expect(host.textContent).not.toContain("private/archived");
  expect(host.textContent).toContain("Astra · high");
  expect(host.textContent).toContain("Retry charges twice.");
  expect(host.textContent).toContain("Checks");
});

it("offers only enabled reviewers, allows independent slots and reloads a refused edit without retrying", async () => {
  let current = assignment;
  refuse = { message: "Reviewers have changed." };
  await render(() => reviewed(current), () => { current = { ...assignment, revision: "second", reviewers: [{ model: "gpt-6.3-astra", effort: "medium" }] }; });
  await click("Change reviewers");
  await click("Reviewer 1: private/archived · max");
  expect(Array.from(document.querySelectorAll("[data-model]"), (entry) => entry.getAttribute("data-model"))).toEqual(["gpt-6.3-astra"]);
  expect(document.querySelector("[data-speeds]")).toBeNull();
  await click("Astra at high reasoning");
  await click("Add reviewer");
  await click("Astra at medium reasoning");
  await click("Confirm change");
  expect(calls.filter((call) => call.tool === "review_amend").map((call) => call.input)).toEqual([
    expect.objectContaining({ reviewers: ["high", "high", "medium"].map((effort) => ({ model: "gpt-6.3-astra", effort })) }),
  ]);
  expect(document.body.textContent).toContain(refuse.message);
  expect(host.textContent).toContain("Astra · medium");
});

it("won’t submit a draft if opening it refreshes the assignment", async () => {
  let current = assignment;
  await render(() => reviewed(current));
  current = { ...assignment, revision: "second" };
  await click("Change reviewers");
  expect(document.body.textContent).toContain("Reopen to see the latest reviewers.");
  expect(button("Confirm change").disabled).toBe(true);
  await click("Cancel");
  expect(calls.some((call) => call.tool === "review_amend")).toBe(false);
});

it("keeps confirmation off for the same reviewers in a different order", async () => {
  const model = "gpt-6.3-astra";
  await render(() => reviewed({ ...assignment, reviewers: [{ model, effort: "high" }, { model, effort: "medium" }] }));
  await click("Change reviewers");
  await click("Remove Astra · high");
  await click("Add reviewer");
  await click("Astra at high reasoning");
  expect(button("Confirm change").disabled).toBe(true);
  expect(document.body.textContent).toContain("Choose a different model, effort or number of reviewers.");
});

it("distinguishes a dated snapshot from its namesake in the menu and both sides of the comparison", async () => {
  const model = "gpt-6.2-sol";
  const dated = "gpt-6.2-sol-2026-11-01";
  let offered = [model];
  await render(() => reviewed({
    ...assignment,
    reviewers: [{ model, effort: "high" }],
    models: offered.map((id) => ({ id, name: "GPT-6.2 Sol", company: "openai", defaultEffort: "high", efforts: ["high"] })),
  }));
  expect(host.textContent).toContain("GPT-6.2 Sol · high");
  offered = [model, dated];
  await click("Change reviewers");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(`Before${model} · high`);
  await click(`Reviewer 1: ${model} · high`);
  for (const id of [model, dated]) expect(document.querySelector(`[data-model="${id}"]`)?.textContent).toContain(id);
  await click(`${dated} at high reasoning`);
  expect(button(`Reviewer 1: ${dated} · high`).textContent).toBe(`${dated} · high`);
  expect(button("Confirm change").disabled).toBe(false);
});
