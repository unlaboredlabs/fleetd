// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiBotPicks, AiModel, AiModelRef, AiPick, AiPicksGetOutput } from "../../../shared/contracts";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../dom.test-util";
import { BotModels, WorkspaceModels } from "./Models";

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
/** The picks that went back to Auto when their endpoint was removed. */
let lost: AiPicksGetOutput["lost"];
/** An endpoint with Kimi K3, on or not, on a hub that has endpoints. */
let endpoint: { enabled: boolean } | undefined;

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
    lost = undefined;
    endpoint = undefined;
  },
});

const view = (withBot: boolean): AiPicksGetOutput => ({
  ...workspace,
  ...(lost === undefined ? {} : { lost }),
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
    case "ai_connections_get":
      return ok({ canEdit: role === "owner", connections: [{ id: "a1b2c3d4", name: "Acme", address: "https://api.acme.dev/v1", keySet: true, kinds: ["chat"], models: [{ id: "moonshotai/kimi-k3", name: "Kimi K3", enabled: endpoint?.enabled, context: 262_144, efforts: ["low", "high"] }] }] });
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
    fake.push(endpoint === undefined ? LIVE : { t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: ["ai_connections"] } });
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

it("says which model a pick was on before its endpoint was removed, where the pick is, until it is chosen again", async () => {
  lost = [
    { part: "agents", was: "Kimi K3 on Acme" },
    { part: "leads", bot: true, was: "GLM 5.3 on Acme" },
  ];
  await render(<WorkspaceModels />);
  expect(row("agents")).toContain("Kimi K3 on Acme was removed");
  expect(row("leads")).not.toContain("was removed");
  workspace = { ...workspace, agents: { model: "gemini-4-argon", reasoning: "high" } };
  dom.root.render(null);
  await settle();
  await render(<WorkspaceModels />);
  expect(row("agents")).not.toContain("was removed");
});

it("says an endpoint's model waits for a machine, not that it is off, while none online can run it", async () => {
  models = [...MODELS, { company: "@a1b2c3d4", id: "@a1b2c3d4/moonshotai/kimi-k3", name: "Kimi K3", efforts: ["low", "high"], defaultEffort: "high", connection: { id: "a1b2c3d4", name: "Acme", model: "moonshotai/kimi-k3" }, off: true }];
  workspace = { ...workspace, agents: { model: "@a1b2c3d4/moonshotai/kimi-k3", reasoning: "high" } };
  endpoint = { enabled: true };
  await render(<WorkspaceModels />);
  expect(row("agents")).toContain("No machine online can run it");
  expect(row("agents")).not.toContain("Off in Settings");
  endpoint = { enabled: false };
  dom.root.render(null);
  await settle();
  await render(<WorkspaceModels />);
  expect(row("agents")).toContain("Off in Settings › AI & models");
  expect(row("agents")).not.toContain("No machine");
});

it("offers an endpoint's models under its name, each twin its own, with one search over all", async () => {
  const kimi = (id: string, name: string): AiModel => ({ company: `@${id}`, id: `@${id}/moonshotai/kimi-k3`, name: "Kimi K3", efforts: ["low", "high"], defaultEffort: "high", connection: { id, name, model: "moonshotai/kimi-k3" } });
  models = [...MODELS, kimi("a1b2c3d4", "Acme"), kimi("e5f6a7b8", "Router")];
  const calls: Call[] = [];
  await render(<WorkspaceModels />, calls);
  await open("Agents think with");
  const twins = rows().filter((o) => nameOf(o) === "Kimi K3");
  expect(twins).toHaveLength(2);
  const last = twins[1];
  if (last === undefined) throw new Error("no twin");
  await click(last);
  for (let i = 0; i < 3; i++) await settle();
  expect(sets(calls)).toEqual([{ part: "agents", pick: { model: "@e5f6a7b8/moonshotai/kimi-k3", reasoning: "high" } }]);
});

const twins = (efforts: AiModel["efforts"]): AiModel[] =>
  [["a1b2c3d4", "Acme"], ["e5f6a7b8", "Router"]].map(([id = "", name = ""]) => ({ company: `@${id}`, id: `@${id}/kimi`, name: "Kimi", efforts, defaultEffort: "high", connection: { id, name, model: "kimi" } }));

it("tells a member which endpoint each pick is on when two have the same model", async () => {
  role = "member";
  models = [...MODELS, ...twins(["high"])];
  workspace = { leads: { model: "@a1b2c3d4/kimi", reasoning: "high" }, agents: { model: "@e5f6a7b8/kimi", reasoning: "high" } };
  await render(<WorkspaceModels />);
  expect(row("leads")).toContain("Kimi from Acme · high reasoning");
  expect(row("agents")).toContain("Kimi from Router · high reasoning");
});

it("says from which endpoint to which a bot's lead switches", async () => {
  models = [...MODELS, ...twins(["high"])];
  bot = { leads: { model: "@e5f6a7b8/kimi", reasoning: "high" } };
  lead = { running: { model: "@a1b2c3d4/kimi" }, switching: true };
  await render(<BotModels projectRef={BOT} />);
  expect(row("leads")).toContain("Switching to Kimi from Router… · Kimi from Acme answers until then");
});

it("says the level a pick runs at once its endpoint's model takes others, and none where it takes none", async () => {
  models = twins(["low"]);
  workspace = { leads: { auto: true }, agents: { model: "@e5f6a7b8/kimi", reasoning: "high" } };
  await render(<WorkspaceModels />);
  expect(picker("Agents think with")?.textContent).toBe("Kimi from Router · low");
  role = "member";
  models = twins([]);
  dom.root.render(null);
  await settle();
  await render(<WorkspaceModels />);
  expect(row("agents")).toContain("Kimi from Router");
  expect(row("agents")).not.toContain("reasoning");
});
