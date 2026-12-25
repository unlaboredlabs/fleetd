// @vitest-environment happy-dom
// Settings › AI & models on a workspace that takes endpoints: the providers' lines and pages, adding an endpoint by its
// one test, its models, and what a member reads. The hub here keeps the endpoints as the real one answers them.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { AiConnection, AiConnectionFailure, AiConnectionModel, AiConnectionTried, AiPicksGetOutput } from "../../../../shared/contracts";
import { createDataLayer } from "../../../src/data/queries";
import { DataProvider } from "../../../src/data/react";
import { UiProvider } from "../../../ui";
import { click, domRoot, fakeHub, LIVE, settle, type Call } from "../../dom.test-util";
import { AiPage, CompanyList } from "../Ai";
import { DetailHost } from "../ListDetail";
import { openItem } from "../reveal";
import { openOption, OPTIONS } from "../search";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const AT = "2026-12-23T09:00:00.000Z";
const SAM = { personId: "p_aaaaaaaa", name: "Sam" };
const [ACME, ROUTER] = ["a1b2c3d4", "e5f6a7b8"];
const KIMI = "moonshotai/kimi-k3";

const model = (at: string, id: string, more: Partial<AiConnectionModel> = {}): AiConnectionModel => ({ id, model: `@${at}/${id}`, name: id, context: 128_000, efforts: ["low", "medium", "high"], defaultEffort: "high", enabled: false, ...more });
const endpoint = (id: string, name: string, more: Partial<AiConnection> = {}): AiConnection => ({ id, name, address: `https://${name.toLowerCase()}.example/v1`, hasKey: true, kinds: ["chat"], listed: 0, models: [], testedAt: AT, ...more });

let role: "owner" | "member";
let serves: boolean;
/** The hub's endpoints, and every model each lists. */
let endpoints: AiConnection[];
let lists: Record<string, AiConnectionModel[]>;
/** What the next add, change or test answers, when it doesn't pass. */
let tried: AiConnectionTried | undefined;
/** A test's answer is held back until `answered` is called. */
let held: boolean;
let answered: (() => void) | undefined;
/** Claude runs on a machine's own sign-in, not on yours. */
let machineLogin: boolean;
/** What a switched model answers instead of taking it. */
let refused: string | undefined;
/** What the page handed main to seal and send. */
let handed: Record<string, unknown>[];
const metrics = vi.fn();

const now = (id: string): AiConnection => {
  const c = endpoints.find((x) => x.id === id);
  if (c === undefined) throw new Error(`no endpoint ${id}`);
  const all = lists[id] ?? [];
  return { ...c, listed: all.length, models: all.filter((m) => m.enabled || m.typed === true) };
};
const edit = (id: string, m: string, by: Partial<AiConnectionModel>) => void (lists[id] = (lists[id] ?? []).map((x) => (x.id === m ? { ...x, ...by } : x)));

const dom = domRoot({
  before: () => {
    role = "owner";
    serves = true;
    endpoints = [];
    lists = {};
    tried = undefined;
    held = false;
    answered = undefined;
    machineLogin = false;
    refused = undefined;
    handed = [];
    metrics.mockClear();
    vi.stubGlobal("fleetd", {
      app: { metrics },
      platform: "linux",
      fixture: null,
      openExternal: () => undefined,
      secret: {
        connection: (_hub: string, request: Record<string, unknown>) => {
          handed.push(request);
          if (tried !== undefined) return Promise.resolve({ ok: true, output: tried });
          const id = (request["id"] as string | undefined) ?? ACME;
          const { problem: _was, ...was } = endpoints.find((x) => x.id === id) ?? endpoint(id, "");
          endpoints = [...endpoints.filter((x) => x.id !== id), { ...was, name: request["name"] as string, address: request["address"] as string }];
          lists[id] ??= [model(id, KIMI, { name: "Kimi K3" }), model(id, "z-ai/glm-5.3", { name: "GLM 5.3" })];
          return Promise.resolve({ ok: true, output: { connection: now(id) } });
        },
      },
    });
  },
  after: () => vi.unstubAllGlobals(),
});

const picks = (): AiPicksGetOutput => ({
  leads: { auto: true },
  agents: { auto: true },
  autoLead: { model: "claude-opus-5-6" },
  models: [
    { company: "claude", id: "claude-opus-5-6", name: "Opus 5.6", efforts: ["low", "medium", "high"], defaultEffort: "high" },
    ...endpoints.flatMap((c) => now(c.id).models.filter((m) => m.enabled).map((m) => ({ company: `@${c.id}`, id: m.model, name: m.name, efforts: m.efforts, defaultEffort: m.defaultEffort, connection: { id: c.id, name: c.name, model: m.id } }))),
  ],
});

const answer = (tool: string, input: unknown) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  const i = input as { connectionId: string; id: string; provider: string; context?: number; enabled?: boolean; efforts?: AiConnectionModel["efforts"] | null };
  switch (tool) {
    case "hub_info":
      return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", me: { ...SAM, role, createdAt: AT } });
    case "claude_accounts_get":
      return ok({
        leadsRunOn: { kind: "account", account: { kind: "person", personId: SAM.personId } },
        settings: { membersUseHubApi: true },
        me: {
          person: SAM,
          mayUseHubApi: false,
          runsOn: machineLogin ? { kind: "machine_login" } : { kind: "account", account: { kind: "person", personId: SAM.personId } },
          ...(machineLogin ? {} : { subscription: { connectedAt: AT, sealedOn: [] } }),
          accounts: machineLogin ? [] : [{ account: { kind: "person", personId: SAM.personId }, connectedAt: AT, sealedOn: [], room: 72 }],
        },
        people: [],
      });
    case "model_accounts_get":
      return ok({ provider: i.provider, leadsRunOn: { kind: "machine_login" }, settings: { membersUseHubApi: true }, me: { person: SAM, mayUseHubApi: false, runsOn: { kind: "machine_login" } } });
    case "antigravity_status":
    case "xai_status":
    case "openai_status":
      return ok({ machines: [], keyIn: [] });
    case "ai_models_get":
      return ok({
        canEdit: role === "owner",
        companies: ["claude", "google", "openai", "xai"].map((company) => ({
          company,
          connected: company === "claude",
          source: "live",
          models: company === "claude" ? [{ id: "claude-opus-5-6", name: "Opus 5.6", efforts: ["high"], defaultEffort: "high", enabled: true }, { id: "claude-haiku-5-5", name: "Haiku 5.5", efforts: ["high"], defaultEffort: "high", enabled: false }] : [],
        })),
      });
    case "ai_picks_get":
      return ok(picks());
    case "ai_connections_get":
      return ok({ canEdit: role === "owner", connections: endpoints.map((c) => now(c.id)) });
    case "ai_connection_models_get":
      return ok({ models: lists[i.connectionId] ?? [] });
    case "ai_connection_test":
      if (held) return new Promise<{ ok: true; output: unknown }>((resolve) => (answered = () => resolve({ ok: true, output: tried })));
      if (tried !== undefined) return ok(tried);
      endpoints = endpoints.map((c) => {
        const { problem: _was, ...rest } = c;
        return c.id === i.connectionId ? rest : c;
      });
      return ok({ connection: now(i.connectionId) });
    case "ai_connection_model_set": {
      if (refused !== undefined) return Promise.resolve({ ok: false as const, error: { code: "failed", message: refused } });
      const said = lists[i.connectionId]?.find((m) => m.id === i.id)?.effortsSaid ?? ["low", "medium", "high"];
      edit(i.connectionId, i.id, {
        ...(i.enabled === undefined ? {} : { enabled: i.enabled }),
        ...(i.context === undefined ? {} : { context: i.context, contextSet: true as const }),
        ...(i.efforts === undefined ? {} : i.efforts === null ? { efforts: said, effortsSet: undefined } : { efforts: i.efforts, effortsSet: true as const }),
      } as Partial<AiConnectionModel>);
      return ok({ connection: now(i.connectionId) });
    }
    case "ai_connection_model_add":
      if (tried !== undefined) return ok(tried);
      lists[i.connectionId] = [...(lists[i.connectionId] ?? []), model(i.connectionId, i.id, { context: i.context, contextSet: true, typed: true, enabled: true } as Partial<AiConnectionModel>)];
      return ok({ connection: now(i.connectionId) });
    case "ai_connection_model_remove":
      lists[i.connectionId] = (lists[i.connectionId] ?? []).filter((m) => m.id !== i.id);
      return ok({ connection: now(i.connectionId) });
    case "ai_connection_remove":
      endpoints = endpoints.filter((c) => c.id !== i.connectionId);
      return ok({ canEdit: true, connections: endpoints.map((c) => now(c.id)) });
    default:
      return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  }
};

const rest = async () => {
  for (let i = 0; i < 4; i++) await settle();
};
const render = async (calls: Call[] = [], shown = <AiPage />) => {
  const fake = fakeHub(answer, calls);
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(fake.hub)}>
          <DetailHost>
            {shown}
          </DetailHost>
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    fake.push(serves ? { t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1, features: ["ai_connections"] } } : LIVE);
    fake.push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    await Promise.resolve();
  });
  await rest();
  return calls;
};

/** The page in front: an opened item's, else AI & models itself. */
const page = (): HTMLElement => [...document.querySelectorAll<HTMLElement>("[data-screen^='settings.ai']")].findLast((x) => x.closest("[hidden]") === null) ?? dom.host;
const screen = () => page().dataset["screen"];
const said = () => {
  const copy = document.body.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("[hidden], [data-hint]").forEach((x) => x.remove());
  return copy.textContent;
};
const one = (selector: string): HTMLElement => {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find((x) => x.closest("[hidden]") === null);
  if (el === undefined) throw new Error(`no ${selector}`);
  return el;
};
const maybe = (selector: string): boolean => [...document.querySelectorAll(selector)].some((x) => x.closest("[hidden]") === null);
const press = async (name: string) => {
  const b = [...document.querySelectorAll<HTMLElement>("button, [role='menuitem']")].find((x) => x.closest("[hidden]") === null && (x.textContent === name || x.getAttribute("aria-label") === name));
  if (b === undefined) throw new Error(`no ${name} button`);
  await click(b);
  await rest();
};
const openRow = async (name: string) => {
  await click(one(`[role='listitem'][aria-label='${name}'] button`));
  await rest();
};
const menu = async (name: string, item: string) => {
  const trigger = one(`button[aria-label="${name}: more"]`);
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
  });
  await settle();
  await press(item);
};
const type = async (field: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
const field = (part: string) => one(`[data-field='${part}'] input`) as HTMLInputElement;
const fill = async (parts: Record<string, string>) => {
  for (const [part, text] of Object.entries(parts)) await type(field(part), text);
};
const rows = () => [...page().querySelectorAll<HTMLElement>("[data-endpoint-model]")].map((r) => r.dataset["endpointModel"]);
const toggle = (name: string) => one(`[role='switch'][aria-label='${name}']`);
const search = () => one("input[aria-label^='Search models']") as HTMLInputElement;
const sent = (calls: Call[], tool: string) => calls.filter((c) => c.tool === tool).map((c) => c.input);

const two = () => {
  endpoints = [endpoint(ACME, "Acme"), endpoint(ROUTER, "Router")];
  lists = {
    [ACME]: [model(ACME, KIMI, { name: "Kimi K3", enabled: true, usedBy: ["the workspace's leads"] }), model(ACME, "acme/embed", { name: "Embed", tools: false }), model(ACME, "acme/new", { name: "New" })],
    [ROUTER]: [model(ROUTER, KIMI, { name: "Kimi K3", enabled: true, price: { input: 0.6, output: 2.5 } })],
  };
};

it("shows an old hub's page as it always was: every sign-in on it, and no way to add an endpoint", async () => {
  serves = false;
  const calls = await render();
  expect(maybe("[aria-label='Companies']")).toBe(true);
  expect(maybe("[aria-label='Add an endpoint']")).toBe(false);
  expect(said()).toContain("Available models");
  expect(sent(calls, "ai_connections_get")).toEqual([]);
});

it("gives each provider one line, and a connected one a page of its own with its account and models", async () => {
  await render();
  expect(said()).not.toContain("Available models");
  expect(one("[role='listitem'][aria-label='Claude']").textContent).toContain("72% left1 model");
  // One that isn't connected keeps its sign-in in place.
  expect(one("[role='listitem'][aria-label='OpenAI']").textContent).toContain("Sign in");
  await openRow("Claude");
  expect(screen()).toBe("settings.ai.provider");
  expect(said()).toContain("Account 1");
  expect(one("[data-model='claude-haiku-5-5'] [role='switch']").getAttribute("aria-checked")).toBe("false");
});

it("offers your own endpoint under the providers wherever a model is connected, and opens its form", async () => {
  const left = vi.fn();
  await render([], <CompanyList onLeave={left} />);
  // Every provider's button reads the same: a longer one squeezed Grok Build's name.
  for (const name of ["OpenAI", "Grok Build"]) expect([...one(`[role='listitem'][aria-label='${name}']`).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Use an API key", "Sign in"]);
  await press("Use your own endpoint");
  expect(left).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe("#/settings/ai");
  await render();
  expect(screen()).toBe("settings.ai.add");
  // Once: back on the list, it stays there.
  await act(async () => {
    openItem.close?.();
    await Promise.resolve();
  });
  await rest();
  expect(screen()).toBe("settings.ai");
});

it("offers no endpoint under the providers to a member, before a plan is bought, or where the workspace takes none", async () => {
  role = "member";
  await render([], <CompanyList />);
  expect(said()).not.toContain("Use your own endpoint");
  role = "owner";
  await render([], <CompanyList planLater={() => undefined} />);
  expect(said()).not.toContain("Use your own endpoint");
  serves = false;
  await render([], <CompanyList />);
  expect(said()).not.toContain("Use your own endpoint");
});

it("adds an endpoint by one test, named by its address, and opens it on its models", async () => {
  await render();
  await press("Add an endpoint");
  expect(screen()).toBe("settings.ai.add");
  expect(document.body.textContent).toContain("The first message is about 20,000 tokens: use a GPU or a hosted model.");
  expect(one("button[type='submit']").hasAttribute("disabled")).toBe(true);
  await fill({ address: "api.acme.dev/v1/", key: "made-up-key" });
  act(() => void field("address").dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(field("name").value).toBe("acme.dev");
  // Its own words give way to the ones typed, never "acme.devAcme"; left empty, they come back.
  act(() => field("name").focus());
  expect([field("name").value, field("name").placeholder]).toEqual(["", "acme.dev"]);
  act(() => field("name").blur());
  expect(field("name").value).toBe("acme.dev");
  await press("Test and add");
  expect(handed).toEqual([{ name: "acme.dev", address: "https://api.acme.dev/v1", key: "made-up-key", boxes: [] }]);
  expect(metrics.mock.calls).toEqual([["hub", "account_connected"]]);
  expect(screen()).toBe("settings.ai.endpoint");
  expect(rows()).toEqual(["z-ai/glm-5.3", KIMI]);
  // Nothing is on until a person switches it on.
  expect(toggle("Kimi K3").getAttribute("aria-checked")).toBe("false");
});

it.each<[AiConnectionFailure["at"], string]>([
  ["address", "Can't reach this address"],
  ["address", "This address redirects. Type the one it leads to."],
  ["key", "Acme refuses this key"],
])("puts what the test found wrong under the field it is about, and adds nothing (%s: %s)", async (at, text) => {
  tried = { failure: { at, text } };
  await render();
  await press("Add an endpoint");
  await fill({ address: "https://nothing.invalid/v1", key: "test-key", name: "Test" });
  await press("Test and add");
  expect(screen()).toBe("settings.ai.add");
  expect(metrics).not.toHaveBeenCalled();
  expect(one(`[data-field='${at}']`).textContent).toContain(text);
  expect(document.activeElement).toBe(field(at));
  // What was typed stays, to correct; leaving forgets it.
  expect(field("key").value).toBe("test-key");
  await press("Back to AI & models");
  expect(endpoints).toEqual([]);
  expect(maybe("[role='listitem'][aria-label='Test']")).toBe(false);
  await press("Add an endpoint");
  expect([field("address").value, field("key").value, field("name").value]).toEqual(["", "", ""]);
});

it("says a failure it has no field for beside the button, a dead machine's too", async () => {
  tried = { failure: { at: "other", text: "Acme answered 500" } };
  await render();
  await press("Add an endpoint");
  await fill({ address: "https://acme.example/v1", name: "Acme" });
  await press("Test and add");
  expect(one("form [role='alert']").textContent).toBe("Acme answered 500");
});

it("says under the address that none of the models it lists can be used, where no model was asked for", async () => {
  tried = { failure: { at: "model", text: "No model acme.example lists can run an agent" } };
  await render();
  await press("Add an endpoint");
  await fill({ address: "https://acme.example/v1", name: "Acme" });
  await press("Test and add");
  expect(one("[data-field='address']").textContent).toContain("No model acme.example lists can run an agent");
});

it("asks for a model and its context where an address lists none, and tests with it", async () => {
  tried = { needsModel: true };
  await render();
  await press("Add an endpoint");
  await fill({ address: "http://127.0.0.1:8000/v1", name: "Box" });
  expect(maybe("[data-field='model']")).toBe(false);
  await press("Test and add");
  expect(said()).toContain("This address doesn't list its models. Type one to test it with.");
  await fill({ model: "qwen3.8-coder", context: "9000" });
  await press("Test and add");
  expect(one("[data-field='context']").textContent).toContain("At least 32,000");
  expect(handed).toHaveLength(1);
  await fill({ context: "128,000" });
  tried = { failure: { at: "model", text: "Box doesn't know this model" } };
  await press("Test and add");
  expect(one("[data-field='model']").textContent).toContain("Box doesn't know this model");
  tried = undefined;
  await fill({ model: "qwen3.8" });
  await press("Test and add");
  expect(handed.at(-1)).toMatchObject({ model: { id: "qwen3.8", context: 128_000 } });
  expect(screen()).toBe("settings.ai.endpoint");
});

it("changes an endpoint by the same test, and keeps its saved key when none is typed", async () => {
  two();
  await render();
  await openRow("Acme");
  await menu("Acme", "Edit…");
  expect(field("key").value).toBe("");
  await fill({ name: "Acme EU" });
  await press("Test and save");
  expect(metrics).not.toHaveBeenCalled();
  expect(handed).toEqual([{ id: ACME, name: "Acme EU", address: "https://acme.example/v1", boxes: [] }]);
  expect(screen()).toBe("settings.ai.endpoint");
  expect(said()).toContain("Acme EU");
});

it("asks for the key again when the address moves to another host, and never sends the saved one there", async () => {
  two();
  await render();
  await openRow("Acme");
  await menu("Acme", "Edit…");
  await fill({ address: "https://acme.example/v2" });
  expect(field("key").placeholder).toBe("Leave empty to keep the saved key");
  await fill({ address: "https://eu.acme.example/v1" });
  expect(field("key").placeholder).toBe("The key for eu.acme.example");
  tried = { failure: { at: "key", text: "eu.acme.example asks for a key" } };
  await press("Test and save");
  expect(handed.at(-1)).toEqual({ id: ACME, name: "Acme", address: "https://eu.acme.example/v1", noKey: true, boxes: [] });
  expect(one("[data-field='key']").textContent).toContain("eu.acme.example asks for a key");
  expect(document.activeElement).toBe(field("key"));
  tried = undefined;
  await fill({ key: "made-up-key" });
  await press("Test and save");
  expect(handed.at(-1)).toEqual({ id: ACME, name: "Acme", address: "https://eu.acme.example/v1", key: "made-up-key", boxes: [] });
  expect(screen()).toBe("settings.ai.endpoint");
});

it("removes an endpoint only once asked, naming whose models go back to Auto", async () => {
  two();
  const calls = await render();
  await openRow("Acme");
  await menu("Acme", "Remove…");
  expect(said()).toContain("Remove Acme?");
  expect(said()).toContain("The workspace's leads goes back to Auto.");
  expect(sent(calls, "ai_connection_remove")).toEqual([]);
  await press("Remove");
  expect(sent(calls, "ai_connection_remove")).toEqual([{ connectionId: ACME }]);
  expect(screen()).toBe("settings.ai");
  expect(maybe("[role='listitem'][aria-label='Acme']")).toBe(false);
  expect(maybe("[role='listitem'][aria-label='Router']")).toBe(true);
});

it("switches a model on and off where it stands, and puts it back with why when the hub refuses", async () => {
  two();
  const calls = await render();
  await openRow("Acme");
  const order = rows();
  await click(toggle("New"));
  await rest();
  expect(sent(calls, "ai_connection_model_set")).toEqual([{ connectionId: ACME, id: "acme/new", enabled: true }]);
  expect(said()).toContain("2 on");
  await click(toggle("Kimi K3"));
  await rest();
  // Off, it stays in its place until the page is left.
  expect(rows()).toEqual(order);
  expect(toggle("Kimi K3").getAttribute("aria-checked")).toBe("false");
  refused = "Couldn't save that";
  await click(toggle("Kimi K3"));
  await rest();
  expect(toggle("Kimi K3").getAttribute("aria-checked")).toBe("false");
  expect(said()).toContain("Couldn't save that");
  // One that can't use tools can't be switched on.
  expect(toggle("Embed").hasAttribute("disabled")).toBe(true);
});

it("keeps the same model on two endpoints apart, in the lists and in the picker", async () => {
  two();
  const calls = await render();
  await openRow("Router");
  await click(toggle("Kimi K3"));
  await rest();
  expect(sent(calls, "ai_connection_model_set")).toEqual([{ connectionId: ROUTER, id: KIMI, enabled: false }]);
  await click(toggle("Kimi K3"));
  await rest();
  await press("Back to AI & models");
  expect(one("[role='listitem'][aria-label='Acme']").textContent).toContain("1 model");
  await click(one("[data-model-menu][aria-label='Leads think with']"));
  await rest();
  const options = [...document.querySelectorAll<HTMLElement>("[role='option']")].map((o) => o.dataset["model"]);
  expect(options.filter((o) => o?.endsWith(KIMI))).toEqual([`@${ACME}/${KIMI}`, `@${ROUTER}/${KIMI}`]);
  const list = one("[role='listbox']").textContent;
  expect(list.indexOf("Acme")).toBeLessThan(list.indexOf("Router"));
});

it("opens a model as its own page: its levels, context and price, or that it has none", async () => {
  two();
  const calls = await render();
  await openRow("Acme");
  await press("Kimi K3");
  expect(screen()).toBe("settings.ai.model");
  for (const words of [KIMI, "128K tokens", "No price"]) expect(said()).toContain(words);
  await press("medium");
  expect(sent(calls, "ai_connection_model_set").at(-1)).toEqual({ connectionId: ACME, id: KIMI, efforts: ["low", "high"] });
  await press("Reset");
  expect(sent(calls, "ai_connection_model_set").at(-1)).toEqual({ connectionId: ACME, id: KIMI, efforts: null });
  await press("Back to Acme");
  await press("Back to AI & models");
  await openRow("Router");
  await press("Kimi K3");
  expect(said()).toContain("$0.60 in, $2.50 out");
});

it("asks a model's context before it is switched on where the endpoint doesn't say it", async () => {
  two();
  const { context: _none, ...bare } = model(ACME, "acme/bare", { name: "Bare" });
  lists[ACME]?.push(bare);
  const calls = await render();
  await openRow("Acme");
  await click(toggle("Bare"));
  await rest();
  expect(screen()).toBe("settings.ai.model");
  expect(sent(calls, "ai_connection_model_set")).toEqual([]);
  const context = one("input[aria-label='Context in tokens']") as HTMLInputElement;
  await type(context, "64000");
  act(() => void context.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await rest();
  expect(sent(calls, "ai_connection_model_set")).toEqual([{ connectionId: ACME, id: "acme/bare", context: 64_000, enabled: true }]);
  expect(toggle("Bare").getAttribute("aria-checked")).toBe("true");
});

it("adds an ID the endpoint doesn't list by one test, and takes it away again from its menu", async () => {
  two();
  const calls = await render();
  await openRow("Acme");
  await type(search(), "acme/tuned-2");
  await press("Add acme/tuned-2");
  tried = { failure: { at: "model", text: "Acme doesn't know this model" } };
  await type(one("form input") as HTMLInputElement, "128000");
  await press("Test and add");
  expect(one("form [role='alert']").textContent).toBe("Acme doesn't know this model");
  tried = undefined;
  await press("Test and add");
  expect(sent(calls, "ai_connection_model_add").at(-1)).toEqual({ connectionId: ACME, id: "acme/tuned-2", context: 128_000 });
  expect(screen()).toBe("settings.ai.model");
  await menu("acme/tuned-2", "Remove");
  expect(sent(calls, "ai_connection_model_remove")).toEqual([{ connectionId: ACME, id: "acme/tuned-2" }]);
  expect(screen()).toBe("settings.ai.endpoint");
});

it("says a paused endpoint on its own line and page alone, and lets a test clear it", async () => {
  two();
  endpoints = endpoints.map((c) => (c.id === ACME ? { ...c, problem: { kind: "limit", since: AT, text: "Acme is at its limit" } } : c));
  await render();
  expect(one("[role='listitem'][aria-label='Acme']").textContent).toContain("At its limit");
  expect(one("[role='listitem'][aria-label='Router']").textContent).toContain("1 model");
  await openRow("Acme");
  expect(said()).toContain("Acme is at its limit");
  tried = { failure: { at: "address", text: "Acme is still at its limit" } };
  await press("Test again");
  expect(said()).toContain("Acme is still at its limit");
  tried = undefined;
  await press("Test again");
  expect(said()).not.toContain("Acme is at its limit");
  expect(maybe("[aria-label='Works']")).toBe(true);
});

it("offers a refused key's replacement, and says a model the endpoint no longer lists on its own row", async () => {
  two();
  endpoints = endpoints.map((c) => (c.id === ACME ? { ...c, problem: { kind: "key", since: AT, text: "Acme refuses the key" } } : c));
  edit(ACME, KIMI, { gone: true });
  await render();
  await openRow("Acme");
  expect(one(`[data-endpoint-model='${KIMI}']`).textContent).toContain("No longer listed");
  expect(one("[data-endpoint-model='acme/new']").textContent).not.toContain("No longer listed");
  await press("Replace key");
  expect(screen()).toBe("settings.ai.edit");
  expect(document.activeElement).toBe(field("key"));
});

it("removes a model its endpoint no longer lists, and none it still does", async () => {
  two();
  edit(ACME, "acme/new", { gone: true });
  const calls = await render();
  await openRow("Acme");
  const open = async (id: string) => {
    await click(one(`[data-endpoint-model='${id}'] button`));
    await rest();
  };
  await open(KIMI);
  expect(maybe("button[aria-label='Kimi K3: more']")).toBe(false);
  await press("Back to Acme");
  await type(search(), "new");
  await open("acme/new");
  await menu("New", "Remove");
  expect(sent(calls, "ai_connection_model_remove")).toEqual([{ connectionId: ACME, id: "acme/new" }]);
  expect(screen()).toBe("settings.ai.endpoint");
});

it("lets a member read the endpoints and the models that are on, and change nothing", async () => {
  role = "member";
  two();
  endpoints = endpoints.map((c) => (c.id === ACME ? { ...c, problem: { kind: "key", since: AT, text: "Acme refuses the key" } } : c));
  await render();
  expect(maybe("[aria-label='Add an endpoint']")).toBe(false);
  await openRow("Acme");
  expect(rows()).toEqual([KIMI]);
  expect(said()).toContain("Acme refuses the key");
  for (const none of ["[role='switch']", "input", "[aria-haspopup='menu']"]) expect([...page().querySelectorAll(none)], none).toEqual([]);
  expect(said()).not.toContain("Replace key");
  await press("Kimi K3");
  expect(maybe("[role='switch']")).toBe(false);
  expect(maybe("[role='checkbox']")).toBe(false);
  expect(said()).toContain("low, medium, high");
});

it("never fills the page with a long list: those on, then what a search finds, a count for the rest", async () => {
  endpoints = [endpoint(ROUTER, "Router")];
  lists = { [ROUTER]: Array.from({ length: 300 }, (_, i) => model(ROUTER, `maker-${String(i % 9)}/model-${String(i)}`, { name: `Model ${String(i)}`, maker: `Maker ${String(i % 9)}`, enabled: i < 3 })) };
  await render();
  await openRow("Router");
  expect(rows()).toHaveLength(3);
  expect(search().placeholder).toBe("Search 300 models or type an ID");
  await type(search(), "model");
  expect(rows()).toHaveLength(40);
  expect(said()).toContain("260 more match");
  const order = rows();
  // Switching one on in what a search found moves nothing.
  const id = order.find((x) => lists[ROUTER]?.find((m) => m.id === x)?.enabled === false) ?? "";
  await click(toggle(`Model ${id.split("-").at(-1) ?? ""}`));
  await rest();
  expect(rows()).toEqual(order);
  await type(search(), "");
  expect(rows()).toHaveLength(4);
  // The search is as it was after a model's page.
  await type(search(), "model 299");
  await press("Model 299");
  await press("Back to Router");
  expect(search().value).toBe("model 299");
});

it.each([false, true])("can switch on an exact ID in a list of fine tunes (others on: %s)", async (others) => {
  endpoints = [endpoint(ACME, "Acme")];
  lists = { [ACME]: [...Array.from({ length: 50 }, (_, i) => model(ACME, `ft:llama-3:${String(i)}`, { enabled: others && i < 3 })), model(ACME, "llama-3")] };
  const calls = await render();
  await openRow("Acme");
  await type(search(), "Llama-3");
  expect(rows()[0]).toBe("llama-3");
  await type(search(), "llama-3");
  expect(rows()).toHaveLength(40);
  expect(rows()[0]).toBe("llama-3");
  expect(said()).toContain("11 more match");
  await click(toggle("llama-3"));
  await rest();
  expect(sent(calls, "ai_connection_model_set")).toEqual([{ connectionId: ACME, id: "llama-3", enabled: true }]);
  expect(rows()[0]).toBe("llama-3");
});

it("keeps makerless fine tunes out of the exact result's maker group", async () => {
  endpoints = [endpoint(ACME, "Acme")];
  const tunes = Array.from({ length: 12 }, (_, i) => `ft:llama-3:${String(i)}`);
  lists = { [ACME]: [...tunes.map((id) => model(ACME, id)), model(ACME, "llama-3", { name: "Llama 3", maker: "Meta" }), model(ACME, "tuned/llama-3", { maker: "Tuned" })] };
  await render();
  await openRow("Acme");
  // Each heading with the rows under it; "" for those above the first.
  const groups = () => {
    const out: [string, string[]][] = [["", []]];
    for (const el of one("[role='list'][aria-label=\"Acme's models\"]").children) {
      const id = (el as HTMLElement).dataset["endpointModel"];
      if (id !== undefined) out.at(-1)?.[1].push(id);
      else if (el.getAttribute("role") === "presentation") out.push([el.textContent, []]);
    }
    return out.filter(([, ids]) => ids.length > 0);
  };
  await type(search(), "llama-3");
  expect(groups()).toEqual([
    ["Meta", ["llama-3"]],
    ["Other", tunes],
    ["Tuned", ["tuned/llama-3"]],
  ]);
  // With no exact ID on top, they stand first and need no heading.
  await type(search(), "llama");
  expect(groups()).toEqual([
    ["", tunes],
    ["Meta", ["llama-3"]],
    ["Tuned", ["tuned/llama-3"]],
  ]);
});

it.each([
  ["an endpoint's page", []],
  ["a model's page", ["Kimi K3"]],
])("can open Leads' model via settings search from %s, and AI & models from the sidebar", async (_from, deeper) => {
  two();
  await render();
  const open = async () => {
    await openRow("Acme");
    for (const name of deeper) await press(name);
    expect(screen()).not.toBe("settings.ai");
  };
  await open();
  const option = OPTIONS.find((o) => o.key === "ai.leads");
  if (option === undefined) throw new Error("no Leads' model in search");
  await act(async () => {
    openOption(option);
    await Promise.resolve();
  });
  await rest();
  expect(screen()).toBe("settings.ai");
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Leads/u);
  await open();
  // What the sidebar's own row does for the page it is on.
  await act(async () => {
    openItem.close?.();
    await Promise.resolve();
  });
  await rest();
  expect(screen()).toBe("settings.ai");
});

it("shows a model without a name by its ID's last part, the whole ID on its own page, and finds it by both", async () => {
  const [kimi, glm, tuned] = ["accounts/acme/models/kimi-k3", "accounts/acme/models/glm-5p3", "accounts/me/models/glm-5p3"];
  endpoints = [endpoint(ACME, "Acme")];
  lists = { [ACME]: [model(ACME, kimi, { enabled: true }), model(ACME, glm), model(ACME, tuned)] };
  const calls = await render();
  await openRow("Acme");
  const names = () => [...page().querySelectorAll("[data-endpoint-model] > button:first-child")].map((x) => x.textContent);
  // Two that end the same stay apart by their whole IDs.
  expect(names()).toEqual([glm, tuned, "kimi-k3"]);
  await type(search(), "models/kimi");
  expect(names()).toEqual(["kimi-k3"]);
  await click(toggle("kimi-k3"));
  await rest();
  expect(sent(calls, "ai_connection_model_set")).toEqual([{ connectionId: ACME, id: kimi, enabled: false }]);
  await press("kimi-k3");
  expect(screen()).toBe("settings.ai.model");
  expect(page().querySelector("code")?.textContent).toBe(kimi);
});

it("opens a provider's models where the workspace has it without a plan of yours, and keeps its sign-in on the row", async () => {
  machineLogin = true;
  await render();
  expect(one("[role='listitem'][aria-label='Claude']").textContent).toContain("Sign in");
  await openRow("Claude");
  expect(screen()).toBe("settings.ai.provider");
  expect(one("[data-model='claude-haiku-5-5'] [role='switch']").getAttribute("aria-checked")).toBe("false");
  expect(maybe("[data-add-model='claude']")).toBe(true);
});

it("lets a model that is on be switched off once its endpoint says it can't use tools", async () => {
  two();
  edit(ACME, KIMI, { tools: false });
  const calls = await render();
  await openRow("Acme");
  expect(toggle("Kimi K3").getAttribute("aria-checked")).toBe("true");
  await press("Kimi K3");
  expect(toggle("Kimi K3").hasAttribute("disabled")).toBe(false);
  await press("Back to Acme");
  await click(toggle("Kimi K3"));
  await rest();
  expect(sent(calls, "ai_connection_model_set")).toEqual([{ connectionId: ACME, id: KIMI, enabled: false }]);
  expect(toggle("Kimi K3").hasAttribute("disabled")).toBe(true);
});

it("offers to add an ID of two letters", async () => {
  two();
  await render();
  await openRow("Acme");
  await type(search(), "o3");
  await press("Add o3");
  expect(screen()).toBe("settings.ai.id");
});

it("asks for a model when testing again finds no list and none here to test with", async () => {
  two();
  endpoints = endpoints.map((c) => (c.id === ACME ? { ...c, problem: { kind: "unreachable", since: AT, text: "No answer" } } : c));
  lists[ACME] = [model(ACME, "acme/new")];
  tried = { needsModel: true };
  await render();
  await openRow("Acme");
  await press("Test again");
  expect(screen()).toBe("settings.ai.edit");
  expect(said()).toContain("This address doesn't list its models. Type one to test it with.");
  tried = undefined;
  await fill({ model: "acme/new", context: "128000" });
  await press("Test and save");
  expect(handed.at(-1)).toMatchObject({ id: ACME, address: "https://acme.example/v1", model: { id: "acme/new", context: 128_000 } });
  expect(screen()).toBe("settings.ai.endpoint");
});

it("says on the endpoint itself that its saved key is refused, once Test and save found that", async () => {
  two();
  tried = { failure: { at: "key", text: "acme.example refuses this key" }, connection: { ...now(ACME), problem: { kind: "key", since: AT, text: "Acme refuses the key" } } };
  await render();
  await openRow("Acme");
  expect(maybe("[aria-label='Works']")).toBe(true);
  await menu("Acme", "Edit…");
  await press("Test and save");
  expect(screen()).toBe("settings.ai.edit");
  expect(one("[data-field='key']").textContent).toContain("acme.example refuses this key");
  await press("Back to Acme");
  expect(maybe("[aria-label='Works']")).toBe(false);
  expect(said()).toContain("Acme refuses the key");
});

it("lets an answer that comes after its page was left move nothing", async () => {
  two();
  endpoints = endpoints.map((c) => (c.id === ACME ? { ...c, problem: { kind: "unreachable", since: AT, text: "No answer" } } : c));
  const late = { needsModel: true, connection: now(ACME) } as const;
  held = true;
  tried = late;
  await render();
  await openRow("Acme");
  await press("Test again");
  await press("Back to AI & models");
  await press("Add an endpoint");
  await fill({ address: "https://fresh.example/v1", name: "Fresh" });
  await act(async () => {
    answered?.();
    await Promise.resolve();
  });
  await rest();
  expect(screen()).toBe("settings.ai.add");
  await click(one("button[type='submit']"));
  await rest();
  expect(handed.at(-1)).toEqual({ address: "https://fresh.example/v1", name: "Fresh", boxes: [] });
});
