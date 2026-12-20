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

const assignment: ReviewAssignment = {
  revision: "first",
  headSha: "a".repeat(40),
  reviewers: [{ model: "private/archived", effort: "max" }, { model: "gpt-6.3-astra", effort: "high", mandate: "required" }],
  models: [{ id: "gpt-6.3-astra", name: "Astra", company: "openai", defaultEffort: "medium", efforts: ["medium", "high"], speeds: ["fast"] }],
};

it.each([
  ["merged", "approved", {}, "Approved on GitHub"],
  ["merged", "dismissed", {}, "Review dismissed"],
  ["open", "approved", { github: "pending" }, "Review required on GitHub"],
  ["open", "dismissed", { github: "approved" }, "Approved on GitHub"],
] as const)("shows the GitHub review after a rebase: %s, %s with %j", async (state, verdict, decision, expected) => {
  const approval = { login: "dana", verdict: "approved", at: ROW.updatedAt, text: "", current: true };
  const summary = () => host.querySelector('[aria-label="Summary"]')?.textContent;
  await render(() => ({
    ...got(), headSha: "a".repeat(40), reviews: [approval],
    pr: { ...ROW, review: { state: "approved", done: 1, needed: 1 }, council: {
      verdict: "approved", current: true, short: "Approved", line: "Approved.", round: 1, rounds: 3,
      lanes: [{ company: "OpenAI", model: "Astra", verdict: "approved" }], findings: [],
    } },
  }));
  expect(summary()).toContain("Approved");
  act(() => root.render(null));
  await render(() => ({
    ...got(), headSha: "b".repeat(40), reviews: [{ ...approval, verdict, current: false }],
    pr: { ...ROW, state, queue: state === "merged" ? { ...QUEUE, state } : QUEUE, review: { state: "pending", done: 0, needed: 0, ...decision } },
  }));
  expect(summary()).toContain(expected);
});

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

it("keeps and adds reviewers without reasoning controls at their default effort", async () => {
  const custom = { model: "grok-custom", effort: "high" } as const;
  await render(() => reviewed({ ...assignment, reviewers: [custom], models: [...assignment.models,
    { id: custom.model, name: "Grok custom", company: "xai", defaultEffort: custom.effort, efforts: [] },
  ] }));
  await click("Change reviewers");
  expect(button("Reviewer 1: Grok custom").textContent).toBe("Grok custom");
  await click("Add reviewer");
  const row = document.querySelector<HTMLElement>('[data-model="grok-custom"]');
  if (!row) throw new Error("Missing Grok custom reviewer");
  expect(row.querySelector('[role="group"]')).toBeNull();
  act(() => row.click());
  await settle();
  expect(button("Confirm change").disabled).toBe(false);
  await click("Confirm change");
  expect(calls.find(call => call.tool === "review_amend")?.input).toMatchObject({ reviewers: [custom, custom] });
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
