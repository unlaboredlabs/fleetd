// @vitest-environment happy-dom
// Settings › AI's Recommended setup: what fits shows, a press asks before anything changes, each line of memory that
// speaks of models stays unless the person says to replace it, and a member only reads.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiSetup, AiSetupModel, AiSetupPreviewOutput, AiSetupsGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { Setups } from "./Setups";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const OPUS: AiSetupModel = { company: "claude", model: "claude-opus-5-6", name: "Opus 5.6" };
const ASTRA: AiSetupModel = { company: "openai", model: "gpt-6.3-astra", name: "GPT-6.3 Astra" };
const BOTH: AiSetup = { id: "claude-openai", companies: ["claude", "openai"], lead: OPUS, agents: [OPUS, ASTRA], reviews: [OPUS, ASTRA], reviewed: "Not the writer's model", rules: ["Agents run on Opus 5.6 or GPT-6.3 Astra."] };
const CLAUDE: AiSetup = { id: "claude", companies: ["claude"], lead: OPUS, agents: [OPUS], reviews: [OPUS], reviewed: "One", rules: ["Agents run on Opus 5.6."] };
const LINE = "Reviews always run on Opus 5.5 at high.";

let view: AiSetupsGetOutput;
let preview: AiSetupPreviewOutput;
let refusal: string | undefined;

const dom = domRoot({
  before: () => {
    view = { canEdit: true, setups: [BOTH, CLAUDE] };
    preview = {
      setup: BOTH,
      leads: { from: "Auto", to: "Opus 5.6, high" },
      agents: { from: "GPT-6.2 Sol, high", to: "Auto" },
      switchedOn: [ASTRA],
      memory: "yours",
      adds: BOTH.rules,
      removes: [],
      conflicts: [{ id: "c1", text: LINE, where: ["Your memory"] }],
      ownPicks: [{ bot: "Shop", parts: ["leads"] }],
    };
    refusal = undefined;
  },
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "ai_setups_get":
      return ok(view);
    case "ai_models_get":
      return ok({ canEdit: true, companies: [] });
    case "ai_setup_preview":
      return ok(preview);
    case "ai_setup_set": {
      if (refusal !== undefined) return Promise.resolve({ ok: false as const, error: { code: "invalid", message: refusal } });
      const { setup } = input as { setup: string | null };
      const { on: _was, ...rest } = view;
      view = setup === null ? rest : { ...rest, on: { setup: setup === CLAUDE.id ? CLAUDE : BOTH, drift: [] } };
      return ok(view);
    }
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const render = async () => {
  const calls: Call[] = [];
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <Setups />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  await wait();
  return calls;
};
const wait = async () => {
  for (let i = 0; i < 4; i++) await settle();
};
const button = (name: string): HTMLButtonElement => {
  const all = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
  const found = all.at(-1);
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
const press = async (name: string) => {
  await click(button(name));
  await wait();
};
const dialog = () => document.querySelector<HTMLElement>("[role='dialog']");
const sets = (calls: Call[]) => calls.filter((c) => c.tool === "ai_setup_set").map((c) => c.input);

it("says nothing when no setup fits", async () => {
  view = { canEdit: true, setups: [] };
  await render();
  expect(dom.host.textContent).toBe("");
});

it("shows who leads, works and reviews, and closing the preview changes nothing", async () => {
  const calls = await render();
  expect([...dom.host.querySelectorAll("dl > div")].map((x) => x.textContent)).toEqual([
    "LeadsOpus 5.6High",
    "AgentsOpus 5.6GPT-6.3 AstraHigh for hard work\nMedium for small changes",
    "ReviewsOpus 5.6GPT-6.3 AstraNot the writer's model",
  ]);
  await press("Turn on");
  const said = dialog()?.textContent ?? "";
  for (const words of ["Auto → Opus 5.6, high", "GPT-6.2 Sol, high → Auto", "Switches onGPT-6.3 Astra", "Added to your memoryAgents run on Opus 5.6 or GPT-6.3 Astra.", LINE, "ShopKeeps its own Leads model"]) expect(said).toContain(words);
  await press("Cancel");
  expect(dialog()).toBeNull();
  expect(sets(calls)).toEqual([]);
});

it("keeps a line about models unless the person says to replace it", async () => {
  const calls = await render();
  await press("Turn on");
  await press("Turn on");
  expect(sets(calls)).toEqual([{ setup: "claude-openai" }]);
  expect(dialog()).toBeNull();
  expect(button("Turn off")).toBeTruthy();

  await press("Claude setup");
  await press("Replace");
  await press("Switch");
  expect(sets(calls).at(-1)).toEqual({ setup: "claude", replace: ["c1"] });
});

it("stays open with the hub's reason when it refuses, each line asked about anew", async () => {
  await render();
  await press("Turn on");
  await press("Replace");
  refusal = "Memory changed since you looked, so nothing was changed.";
  await press("Turn on");
  expect(dialog()?.textContent).toContain(refusal);
  expect(button("Keep").getAttribute("aria-pressed")).toBe("true");
});

it("can't be turned on where the rules don't fit, and says why", async () => {
  preview = { ...preview, full: "Your memory has no room for these rules." };
  await render();
  await press("Turn on");
  expect(dialog()?.textContent).toContain("Your memory has no room for these rules.");
  expect(button("Turn on").disabled).toBe(true);
});

it("says what no longer matches, and a member reads it without a button", async () => {
  view = { canEdit: false, setups: [BOTH, CLAUDE], on: { setup: BOTH, drift: ["Leads now run on Opus 5.5, high"] } };
  await render();
  expect(dom.host.textContent).toContain("This no longer matches: Leads now run on Opus 5.5, high.");
  expect([...dom.host.querySelectorAll("button")].filter((b) => !b.disabled)).toEqual([]);
});
