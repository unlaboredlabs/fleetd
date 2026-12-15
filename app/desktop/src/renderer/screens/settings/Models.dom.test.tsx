// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiBotPicks, AiModel, AiModelRef, AiPick, AiPicksGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { BotModels } from "./Models";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-09T10:00:00.000Z";
const BOT = { machineId: "devbox", projectId: "acme" };
const MODELS: AiModel[] = [
  { company: "claude", id: "claude-opus-5-5", name: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { company: "claude", id: "claude-opus-5-5", fast: true, name: "Opus 5.5 Fast", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { company: "google", id: "gemini-4-argon", name: "Gemini 4 Argon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { company: "openai", id: "gpt-6.2-luna", name: "GPT-6.2 Luna", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", refused: "Your plan doesn't include this model." },
];
/** A model switched off in Settings › AI that a pick still names: ai_picks_get lists it only then. */
const OFF: AiModel = { company: "claude", id: "claude-opus-5", name: "Opus 5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", off: true };
/** A model of a company no longer connected that a pick still names. */
const GONE: AiModel = { company: "google", id: "gemini-3-neon", name: "Gemini 3 Neon", efforts: ["low", "medium", "high"], defaultEffort: "high", off: true };

let models: AiModel[];
/** The companies ai_models_get says aren't connected. */
let unconnected: string[];
let role: "owner" | "member";
let workspace: { leads: AiPick; agents: AiPick };
let bot: AiBotPicks;
/** The bot's lead as its machine says it runs: the model its session serves, switching, or why it couldn't. */
let lead: { running?: AiModelRef; switching?: true; error?: string };
/** Whether choosing the bot's Lead starts a switch, as the hub does where the pick's model isn't the running one. */
let switchOnPick: boolean;
/** ai_picks_set's answers, held until the test lets them go (`release`), when set. */
let held: (() => void)[] | undefined;

const dom = domRoot({
  before: () => {
    role = "owner";
    models = MODELS;
    unconnected = [];
    workspace = { leads: { auto: true }, agents: { auto: true } };
    bot = {};
    lead = { running: { model: "claude-opus-5-5" } };
    switchOnPick = true;
    held = undefined;
  },
});

const view = (withBot: boolean): AiPicksGetOutput => ({
  ...workspace,
  ...(withBot
    ? {
        bot,
        ...(lead.running === undefined ? {} : { leadRunning: lead.running }),
        ...(lead.switching === undefined ? {} : { leadRestarting: true as const }),
        ...(lead.error === undefined ? {} : { leadSwitchError: lead.error }),
      }
    : {}),
  autoLead: { model: "claude-opus-5-5" },
  models: [...models, ...[OFF, GONE].filter((m) => [workspace.leads, workspace.agents].some((p) => "model" in p && p.model === m.id))],
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", me: { personId: "p_aaaaaaaa", name: "Sam", role, createdAt: AT } });
    case "ai_models_get":
      return ok({ canEdit: role === "owner", companies: ["claude", "google", "openai"].map((company) => ({ company, connected: !unconnected.includes(company), source: "fallback", models: [] })) });
    case "ai_picks_get":
      return ok(view((input as { projectId?: string }).projectId !== undefined));
    case "ai_picks_set": {
      const i = input as { projectId?: string; part: "leads" | "agents"; pick: AiPick | null };
      if (i.projectId === undefined) workspace = { ...workspace, [i.part]: i.pick ?? { auto: true } };
      else if (i.pick === null) {
        const { [i.part]: _gone, ...rest } = bot;
        bot = rest;
      } else bot = { ...bot, [i.part]: i.pick };
      if (i.projectId !== undefined && i.part === "leads" && switchOnPick) lead = { ...(lead.running === undefined ? {} : { running: lead.running }), switching: true };
      const out = { ...view(i.projectId !== undefined), next: "ok" };
      if (held === undefined) return ok(out);
      const wait = held;
      return new Promise<{ ok: true; output: unknown }>((r) => wait.push(() => r({ ok: true, output: out })));
    }
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const render = async (node: React.ReactNode, calls: Call[] = []) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>{node}</DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  for (let i = 0; i < 4; i++) await settle();
  return fake;
};

const picker = (label: string): HTMLElement | null => dom.host.querySelector<HTMLElement>(`[data-model-menu][aria-label="${label}"]`);
/** Opens a menu: its rows by name. */
const open = async (label: string): Promise<string[]> => {
  const trigger = picker(label);
  if (trigger === null) throw new Error(`no menu ${label}`);
  await click(trigger);
  await settle();
  return rows().map(nameOf);
};
const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>("[role='option']")];
/** A row's name: its first line. */
const nameOf = (o: HTMLElement): string => o.firstElementChild?.firstElementChild?.textContent ?? "";
const choose = async (label: string, name: string) => {
  await open(label);
  const found = rows().find((o) => nameOf(o) === name);
  if (found === undefined) throw new Error(`no row ${name}`);
  await click(found);
  for (let i = 0; i < 3; i++) await settle();
};
const row = (part: string): string => {
  const r = dom.host.querySelector<HTMLElement>(`[data-pick='${part}']`)?.cloneNode(true) as HTMLElement | undefined;
  if (r === undefined) throw new Error(`no ${part} row`);
  r.querySelectorAll("[data-hint]").forEach((h) => h.remove());
  return r.textContent;
};
const sets = (calls: Call[]) => calls.filter((c) => c.tool === "ai_picks_set").map((c) => c.input);
it("picks in quick succession go in order, and only the last one shows and is switched to", async () => {
  held = [];
  const calls: Call[] = [];
  await render(<BotModels projectRef={BOT} />, calls);
  await choose("Leads think with", "Gemini 4 Argon");
  await choose("Leads think with", "GPT-6.2 Luna");
  await choose("Leads think with", "Opus 5.5 Fast");
  expect(sets(calls).map((i) => (i as { pick: AiPick }).pick)).toEqual([
    { model: "gemini-4-argon", reasoning: "high" },
    { model: "gpt-6.2-luna", reasoning: "high" },
    { model: "claude-opus-5-5", reasoning: "high", fast: true },
  ]);
  // The first two answers come back while the last is still on its way: the picker stays on the last.
  const [a, b, c] = held.splice(0);
  a?.();
  b?.();
  for (let i = 0; i < 3; i++) await settle();
  expect(picker("Leads think with")?.textContent).toBe("Opus 5.5 Fast · high");
  expect(row("leads")).toContain("Switching to Opus 5.5 Fast…");
  c?.();
  for (let i = 0; i < 3; i++) await settle();
  expect(picker("Leads think with")?.textContent).toBe("Opus 5.5 Fast · high");
  expect(row("leads")).toContain("Switching to Opus 5.5 Fast… · Opus 5.5 answers until then");
});
