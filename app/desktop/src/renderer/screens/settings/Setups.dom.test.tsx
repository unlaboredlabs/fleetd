// @vitest-environment happy-dom
// Settings › AI's Recommended setup: what fits shows, a press asks before anything changes, each line of memory that
// speaks of models stays unless the person says to replace it, and a member only reads.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiSetup, AiSetupModel, AiSetupPreviewOutput, AiSetupsGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, settle, type Call } from "../dom.test-util";
import { Setups } from "./Setups";

/** The hub live, saying it serves the setups. */
const SERVES = { t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: ["ai_setups"] } } as const;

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
let unread: string | undefined;
let live: Parameters<ReturnType<typeof fakeHub>["push"]>[0];

const dom = domRoot({
  before: () => {
    view = { canEdit: true, setups: [BOTH, CLAUDE] };
    preview = {
      setup: BOTH,
      leads: { from: "Auto", to: "Opus 5.6, high" },
      agents: { from: "GPT-6.2 Sol, high", to: "Auto" },
      switchedOn: [ASTRA],
      adds: [{ where: "your memory", lines: BOTH.rules }],
      removes: [],
      conflicts: [{ id: "c1", text: LINE, where: ["Your memory"] }],
      ownPicks: [{ bot: "Shop", parts: ["leads"] }],
    };
    refusal = undefined;
    unread = undefined;
    live = SERVES;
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
      return unread === undefined ? ok(preview) : Promise.resolve({ ok: false as const, error: { code: "invalid", message: unread } });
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
    fake.push(live);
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

it("a member with none on sees the setups and can open none", async () => {
  view = { canEdit: false, setups: [BOTH, CLAUDE] };
  await render();
  expect(dom.host.textContent).toContain("Recommended setup");
  expect(dom.host.textContent).toContain("Other setups");
  expect([...dom.host.querySelectorAll("button")].filter((b) => !b.disabled)).toEqual([]);
});

it("stays with every provider disconnected, to be turned off", async () => {
  view = { canEdit: true, setups: [], on: { setup: BOTH, drift: ["Claude and OpenAI aren't connected"] } };
  const calls = await render();
  expect(dom.host.textContent).toContain("This no longer matches: Claude and OpenAI aren't connected.");
  expect(() => button("Match again")).toThrow();
  preview = { switchedOn: [], adds: [], removes: [{ where: "your memory", lines: BOTH.rules }], conflicts: [], ownPicks: [] };
  await press("Turn off");
  await press("Turn off");
  expect(sets(calls)).toEqual([{ setup: null }]);
  expect(dom.host.textContent).toBe("");
});

it("counts many lines about models, each kept or replaced on its own", async () => {
  preview = { ...preview, conflicts: Array.from({ length: 8 }, (_, i) => ({ id: `c${String(i)}`, text: `Rule ${String(i)} on Opus 5.5.`, where: ["Your memory"] })) };
  const calls = await render();
  await press("Turn on");
  expect(dialog()?.textContent).toContain("Already in memory8 lines");
  const third = document.querySelectorAll("[data-conflict]")[2];
  await click([...(third?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Replace") as HTMLButtonElement);
  await press("Turn on");
  expect(sets(calls)).toEqual([{ setup: "claude-openai", replace: ["c2"] }]);
});

it("turning off says which memory each line goes back to, and only counts another person's", async () => {
  view = { canEdit: true, setups: [BOTH, CLAUDE], on: { setup: BOTH, drift: [] } };
  preview = { switchedOn: [], adds: [{ where: "Shop's memory", lines: [LINE] }, { where: "another person's memory", lines: [], hidden: 2 }], removes: [{ where: "each bot's memory", lines: BOTH.rules }], conflicts: [], ownPicks: [] };
  await render();
  await press("Turn off");
  expect([...document.querySelectorAll("[role='dialog'] dl > div")].map((x) => x.textContent)).toEqual([
    `Back in Shop's memory${LINE}`,
    "Back in another person's memory2 lines, shown only to them",
    `Taken out of each bot's memory${BOTH.rules.join("")}`,
  ]);
});

it("a preview the workspace refuses says why, with nothing to confirm", async () => {
  unread = "That setup doesn't fit the providers connected now.";
  await render();
  await press("Turn on");
  expect(dialog()?.textContent).toContain(unread);
  expect(button("Turn on").disabled).toBe(true);
});
