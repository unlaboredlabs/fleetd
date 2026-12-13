// @vitest-environment happy-dom
// A PR's review as one verdict: the stopped review's choices reach the workspace as review_choose, a finding reads as
// file:line with its failing test one press away, notes stay folded, and a record this build can't draw leaves the
// PR page up with Try again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PrCouncil } from "../../../shared/contracts";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { TooltipProvider } from "../../ui/primitives/Tooltip";
import { Council } from "./Council";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STOPPED = {
  verdict: "needs-you",
  line: "Review reached 3 rounds; back with the lead.",
  short: "3 rounds",
  round: 3,
  rounds: 3,
  lanes: [
    { company: "Claude", model: "Opus 5.5", verdict: "blocked" },
    {
      company: "Google Antigravity",
      model: "Gemini 4 Neon",
      verdict: "blocked",
    },
    { company: "OpenAI", model: "GPT-6.2 Sol", verdict: "approved" },
  ],
  findings: [
    {
      bucket: "must",
      claim: "A gift card larger than the order makes the tax negative.",
      path: "src/tax/apply.ts",
      line: 57,
      at: "src/tax/apply.ts:57",
      by: "Opus 5.5, Gemini 4 Neon",
      state: "open",
      after: "Back after 2 fixes",
    },
    {
      bucket: "must",
      claim: "Deleting an account mid-checkout left a cart nobody owns.",
      path: "src/cart/store.ts",
      line: 102,
      by: "Proven by a failing test",
      state: "fixed",
      after: "Fixed",
      proof: {
        kind: "test",
        test: "test/cart/store.test.ts › orphan cart",
        url: "https://github.com/acme/storefront/blob/abc/test/cart/store.test.ts#L60",
      },
    },
    {
      bucket: "followup",
      claim: "Store credit isn’t taken off before tax.",
      path: "src/tax/apply.ts",
      line: 51,
      by: "Outside the brief",
      after: "Store credit before tax",
    },
    {
      bucket: "note",
      claim: "The rate table is read on every call.",
      path: "src/tax/rates.ts",
      line: 12,
      by: "Opus 5.5",
    },
  ],
  ask: {
    why: "1 must-fix finding is still open after 3 rounds.",
    limit: "rounds",
    choices: [
      { id: "round", label: "One more round" },
      { id: "merge", label: "Merge as is", personOnly: true },
    ],
  },
} satisfies PrCouncil;

let host: HTMLDivElement;
let root: Root;
let calls: { tool: string; input: unknown }[];
let opened: string[];
let refuse: { message: string; fix?: string } | undefined;

beforeEach(() => {
  calls = [];
  opened = [];
  refuse = undefined;
  vi.stubGlobal("fleetd", {
    openExternal: (url: string) => (opened.push(url), Promise.resolve({ ok: true })),
    app: { logError: () => Promise.resolve() },
  });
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

const render = async (council: PrCouncil) => {
  let listener: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      if (tool === "review_choose" && refuse !== undefined)
        return Promise.resolve({
          ok: false,
          error: { code: "forbidden", ...refuse },
        });
      return Promise.resolve({
        ok: true,
        output: tool === "review_choose" ? { choice: (input as { choice: string }).choice, council } : {},
      });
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
          <Council council={council} repo="acme/storefront" number={232} />
        </TooltipProvider>
      </DataProvider>,
    ),
  );
  act(() => {
    listener(live());
    listener(snapshot(1));
  });
  await settle();
};

const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name);
const press = async (name: string) => {
  const b = button(name);
  if (b === undefined) throw new Error(`no button ${name}`);
  act(() => b.click());
  await settle();
};

it("sends the person's choice to the workspace as review_choose, then says it's done", async () => {
  await render(STOPPED);
  expect([...host.querySelectorAll("[aria-label='Review limit'] button")].map((b) => b.textContent)).toEqual([
    "One more round",
    "Merge as is",
  ]);
  await press("One more round");
  expect(calls.filter((c) => c.tool === "review_choose")).toEqual([
    {
      tool: "review_choose",
      input: { repo: "acme/storefront", number: 232, choice: "round" },
    },
  ]);
  expect(host.textContent).toContain("One more round: done.");
});

it("shows the workspace's refusal and keeps the choices", async () => {
  refuse = { message: "Only a person may choose Merge as is." };
  await render({ ...STOPPED, ask: { ...STOPPED.ask, revision: "displayed-review" } });
  await press("Merge as is");
  expect(calls).toContainEqual({ tool: "review_choose", input: { repo: "acme/storefront", number: 232, choice: "merge", revision: "displayed-review" } });
  expect(host.querySelector("[role='alert']")?.textContent).toBe("Only a person may choose Merge as is.");
  expect(button("One more round")?.disabled).toBe(false);
});

it("reads a finding's place as file:line, and opens a failing test's proof", async () => {
  await render(STOPPED);
  const must = [...host.querySelectorAll("section[aria-label='Must fix'] li")];
  expect(must[0]?.textContent).toContain("apply.ts:57");
  expect(must[0]?.textContent).not.toContain("src/tax/apply.ts");
  await press("Proven by a failing test");
  expect(opened).toEqual(["https://github.com/acme/storefront/blob/abc/test/cart/store.test.ts#L60"]);
  expect(host.querySelector("section[aria-label='Follow-up']")?.textContent).toContain("Task: Store credit before tax");
});

it("keeps notes folded until asked", async () => {
  await render(STOPPED);
  expect(host.textContent).not.toContain("The rate table is read on every call.");
  await press("Show");
  expect(host.textContent).toContain("The rate table is read on every call.");
});

it("leaves the page up with Try again when the record can't be drawn", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await render({
    ...STOPPED,
    findings: null as unknown as PrCouncil["findings"],
  });
  expect(host.querySelector("[data-crashed]")?.textContent).toContain("Try again");
});
