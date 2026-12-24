// @vitest-environment happy-dom
// Settings › Vault: its rows show only on a hub that serves it; it lists the team's logins, cards and addresses, a
// project's tab its variables; an item's fields are dots until Show, which goes through main (Touch ID there), and
// hide again when the window loses focus; Copy goes through main too, so the page never holds a copied value; Add sends
// the typed fields to main to seal, never to the hub, and names no scope; an item only its creator or an admin may
// show or change says so; items set aside for the person have a section of their own, only when there are some; an
// older hub's items are one list.
import { act, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { VaultItemSummary } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import type { VaultCopyRequest, VaultRevealRequest, VaultSaveRequest } from "../../../shared/ipc";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadSettingsTab } from "./SettingsScreen";
import { SettingsSheet } from "./SettingsSheet";
import { VAULT_VIRTUAL_OVER } from "./Vault";
import { click, domRoot, settle } from "../dom.test-util";

beforeAll(() => Promise.all([preloadSettingsTab("vault"), preloadSettingsTab("project-vault")]));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => {
  (globalThis as { fleetd?: unknown }).fleetd = { platform: "linux" };
});

const CANARY = "canary-7Qx-not-a-real-secret";
const AT = "2026-11-09T10:00:00.000Z";
const base = { canEdit: true, canReveal: true, createdMs: 0, updatedMs: 0, updatedBy: "human:laptop", version: 1 };
const amazon: VaultItemSummary = { ...base, itemId: "V00000000000000000000000000000001", kind: "login", scope: "hub", label: "Amazon", meta: { source: { kind: "typed" }, sites: ["amazon.com"], fields: ["username", "password"] } };
const teamCard: VaultItemSummary = { ...base, canEdit: false, canReveal: false, itemId: "V00000000000000000000000000000002", kind: "card", scope: "hub", label: "Workspace Visa", meta: { source: { kind: "typed" }, brand: "visa", last4: "4242" } };
/** Set aside: Sam's own from before the team vault, never shared. */
const oldCard: VaultItemSummary = { ...base, itemId: "V00000000000000000000000000000004", kind: "card", scope: "person", label: "Sam's Amex", meta: { source: { kind: "typed" }, brand: "amex", last4: "0005" } };
const oldEnv: VaultItemSummary = { ...base, itemId: "V00000000000000000000000000000005", kind: "env", scope: "person", label: "OPENAI_KEY", envName: "OPENAI_KEY", meta: { source: { kind: "typed" }, secret: true } };
const stripe: VaultItemSummary = { ...base, itemId: "V00000000000000000000000000000003", kind: "env", scope: "project", machineId: "devbox", projectId: "shop", label: "STRIPE_KEY", envName: "STRIPE_KEY", meta: { source: { kind: "typed" }, secret: true, fingerprint: "ab12cd34", bytes: 20 } };
/** Kept for the orders that name it: one open order does. */
const deploy: VaultItemSummary = { ...stripe, itemId: "V00000000000000000000000000000006", label: "DEPLOY_KEY", envName: "DEPLOY_KEY", meta: { source: { kind: "typed" }, secret: true, orders: ["W7"] } };
const region: VaultItemSummary = { ...stripe, itemId: "V00000000000000000000000000000007", label: "REGION", envName: "REGION", value: "eu-west", meta: { source: { kind: "typed" }, secret: false } };

let calls: Array<{ tool: string; input: unknown }>;
let saves: VaultSaveRequest[];
let reveals: VaultRevealRequest[];
let copies: VaultCopyRequest[];
let card: { ref: string; label?: string; brand?: string; last4?: string } | undefined;
/** What vault_list {} gives: the team's items, and those set aside for the caller. */
let team: VaultItemSummary[];
/** What vault_list gives for the bot: its variables. */
let bot: VaultItemSummary[];
const TEAM = ["vault", "vault_team"];

beforeEach(() => {
  calls = [];
  saves = [];
  reveals = [];
  copies = [];
  card = undefined;
  team = [amazon, teamCard];
  bot = [stripe];
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
    copy: () => Promise.resolve(),
    vault: {
      save: (_hub: string, r: VaultSaveRequest): Promise<CallOutcome> => {
        saves.push(r);
        return Promise.resolve({ ok: true, output: { item: { ...amazon, itemId: "V00000000000000000000000000000009", label: r.label ?? "" } } });
      },
      reveal: (_hub: string, r: VaultRevealRequest) => {
        reveals.push(r);
        return Promise.resolve({ ok: true, fields: { username: "sam", password: CANARY } });
      },
      copy: (_hub: string, r: VaultCopyRequest) => {
        copies.push(r);
        return Promise.resolve({ ok: true });
      },
    },
  });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  window.location.hash = "";
});
const dom = domRoot();

const render = async (hash: string, features: string[] = TEAM, page?: ReactNode, snapshot = true) => {
  window.location.hash = hash;
  let send: (frame: HubFrame) => void = () => undefined;
  const hub: HubApi = {
    call: (tool, input) => {
      calls.push({ tool, input });
      const i = input as { machineId?: string; kind?: string };
      if (tool === "vault_list") {
        const all = i.machineId === undefined ? team : (i as { usable?: boolean }).usable === true ? [stripe, teamCard] : bot;
        return Promise.resolve({ ok: true, output: { items: all.filter((x) => i.kind === undefined || x.kind === i.kind) } });
      }
      if (tool === "vault_get") {
        const id = (input as { itemId: string }).itemId;
        const item = [amazon, teamCard, stripe, oldCard, oldEnv, deploy, region].find((x) => x.itemId === id);
        return Promise.resolve({ ok: true, output: { item, activity: [{ n: 4, atMs: Date.parse(AT), action: "fill", outcome: "ok", data: { site: "amazon.com", fields: ["password"] } }] } });
      }
      if (tool === "vault_status") return Promise.resolve({ ok: true, output: { hubBoxKey: "k", keyMode: "file", locked: false, keyMissing: false, recoverySaved: true, migration: { done: true, machines: [] } } });
      if (tool === "vault_move") return Promise.resolve({ ok: true, output: { item: { ...amazon } } });
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { version: "0.0.0", protocol: 1, busy: [], admin: false } });
      if (tool === "mcp_servers_get") return Promise.resolve({ ok: true, output: { global: [], project: [] } });
      if (tool === "project_settings_get")
        return Promise.resolve({ ok: true, output: { settings: { machineId: "devbox", projectId: "shop", title: "Shop", workspaceRoot: "/w/shop", setup: { commands: [], inputs: [] }, env: [{ name: "STRIPE_KEY", kind: "secret", fingerprint: "ab12cd34", bytes: 20, updatedAt: AT }], worktrees: { dir: "/w/wt", baseBranch: "main", worktrees: [] } } } });
      if (tool === "project_purchases") return Promise.resolve({ ok: true, output: { purchases: [], ...(card === undefined ? {} : { card }) } });
      if (tool === "project_card_set") {
        const ref = (input as { card?: string }).card;
        card = ref === undefined ? undefined : { ref, label: "Workspace Visa", brand: "visa", last4: "4242" };
        return Promise.resolve({ ok: true, output: card === undefined ? {} : { card } });
      }
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          {page ?? (
            <SettingsSheet onClose={() => undefined} />
          )}
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  await act(async () => {
    send({ t: "state", state: { phase: "live", hub: "http://devbox:4790", protocol: 1, features } });
    if (snapshot) send({
      t: "snapshot",
      snapshot: {
        cursor: 1,
        attention: [],
        machines: [],
        projects: [{ machineId: "devbox", projectId: "shop", title: "Shop", workspaceRoot: "/w/shop", threads: { running: 0, waiting: 0, idle: 0, failed: 0 }, lastActivityAt: AT }],
      },
    });
    await new Promise((r) => setTimeout(r, 0));
  });
  for (let i = 0; i < 4; i++) await settle();
};

const button = (text: string, within: ParentNode = document.body) => {
  const b = [...within.querySelectorAll("button")].find((x) => x.textContent.trim() === text || x.getAttribute("aria-label") === text);
  if (b === undefined) throw new Error(`no button ${text}`);
  return b;
};
// The item opens as its own page in the list's place: its head (Show, Edit) and its fields.
const panel = () => dom.host.querySelector<HTMLElement>("[data-screen='settings.vault.item']");
/** The item's page head, in the window's head: its back arrow, title, Show and Edit. */
const head = () => document.querySelector<HTMLElement>("[data-page-back]")?.closest("header") ?? null;
/** What the item's page offers, head and body. */
const pageButtons = () => [...(head()?.querySelectorAll("button") ?? []), ...(panel()?.querySelectorAll("button") ?? [])].map((b) => b.textContent);
/** Opens a row's item, by its title. */
const openRow = async (title: string) => {
  const row = dom.host.querySelector<HTMLElement>(`[data-vault-row][aria-label='${title}'] button`);
  if (row === null) throw new Error(`no row ${title}`);
  await click(row);
};
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const fieldByLabel = (label: string): HTMLInputElement | HTMLTextAreaElement => {
  const l = [...document.querySelectorAll("label")].find((x) => x.textContent.trim().startsWith(label));
  const el = l?.htmlFor ? document.getElementById(l.htmlFor) : null;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new Error(`no field ${label}`);
  return el;
};

it("shows an item's fields as dots until Show, through main, and hides them when the window loses focus", async () => {
  await render("#/settings/vault");
  await openRow("Amazon");
  expect(panel()?.textContent).toContain("••••••••");
  expect(panel()?.textContent).toContain("Filled");
  expect(panel()?.textContent).not.toContain(CANARY);
  await click(button("Show", head() ?? dom.host));
  expect(reveals).toEqual([{ itemId: amazon.itemId, label: "Amazon", fields: ["username", "password", "totp", "notes"] }]);
  expect(panel()?.textContent).toContain(CANARY);
  await act(async () => {
    window.dispatchEvent(new Event("blur"));
    await Promise.resolve();
  });
  expect(panel()?.textContent).not.toContain(CANARY);
  // Copy goes through main, which keeps the value from the page.
  await click(button("Copy the password", panel() ?? dom.host));
  expect(copies).toEqual([{ itemId: amazon.itemId, label: "Amazon's password", field: "password" }]);
  expect(JSON.stringify(calls)).not.toContain(CANARY);
});

it("says an item only its creator or an admin may show or change, instead of greying it out", async () => {
  await render("#/settings/vault");
  await openRow("Workspace Visa");
  expect(panel()?.textContent).toContain("Only its creator or an admin can show it. Agents still fill it.");
  expect(panel()?.textContent).toContain("Only its creator or an admin can change or delete it.");
  const words = pageButtons();
  expect(words).not.toContain("Show");
  expect(words).not.toContain("Edit");
  expect(words).not.toContain("Delete…");
  expect(panel()?.textContent).not.toContain("Used by");
  // Its creator or an admin gets Show, Edit and Delete, and no line about it.
  await click(button("Back to Vault"));
  await openRow("Amazon");
  expect(pageButtons()).toEqual(expect.arrayContaining(["Show", "Edit", "Delete…"]));
  expect(panel()?.textContent).not.toContain("Only its creator");
});

const openPlus = async () => {
  const plus = button("Add to the vault");
  await act(async () => {
    plus.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await Promise.resolve();
  });
  await settle();
  return [...document.querySelectorAll<HTMLElement>("[role='menuitem']")];
};

it("adds a login by handing its typed fields to main to seal, never to the hub, and names no scope", async () => {
  await render("#/settings/vault");
  const login = (await openPlus()).find((m) => m.textContent === "Login");
  if (login === undefined) throw new Error("no Login item");
  await click(login);
  await type(fieldByLabel("Websites"), "https://www.github.com/login");
  await type(fieldByLabel("User name"), "sam");
  await type(fieldByLabel("Password"), CANARY);
  await click(button("Add"));
  expect(saves).toEqual([{ kind: "login", label: "github.com", sites: ["github.com"], fields: { username: "sam", password: CANARY } }]);
  expect(JSON.stringify(calls)).not.toContain(CANARY);
});

it("says on each secret's row who gets it, and sets it with one switch where a variable is added or edited", async () => {
  bot = [stripe, deploy, region];
  await render("#/settings/project-vault?for=devbox/shop");
  const line = (name: string) => dom.host.querySelector<HTMLElement>(`[data-vault-row][aria-label='${name}']`)?.textContent;
  expect(line("STRIPE_KEY")).toContain("Secret · Every agent");
  expect(line("DEPLOY_KEY")).toContain("Secret · Named orders only");
  expect(line("REGION")).not.toMatch(/Every agent|Named orders/u);

  // A new variable is every agent's until the switch says otherwise; a plain one has no such switch.
  const variable = (await openPlus()).find((m) => m.textContent === "Variable");
  if (variable === undefined) throw new Error("no Variable item");
  await click(variable);
  const reach = () => {
    const el = document.querySelector<HTMLElement>("[data-vault-reach-switch]");
    if (el === null) throw new Error("no switch for who gets it");
    return el;
  };
  expect(reach().getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).toContain("Every agent of this bot gets it.");
  await type(fieldByLabel("Name"), "PROD_KEY");
  await type(fieldByLabel("Value"), CANARY);
  await click(reach());
  expect(document.body.textContent).toContain("Only the agents of orders the bot's lead names it for get it.");
  await click(button("Add"));
  expect(saves).toEqual([{ kind: "env", scope: "project", machineId: "devbox", projectId: "shop", label: "PROD_KEY", envName: "PROD_KEY", secret: true, reach: "orders", fields: { value: CANARY } }]);

  // Its own page says who gets it; Edit shows the switch as it is, and turning it off gives it to every agent again.
  await openRow("DEPLOY_KEY");
  expect(panel()?.querySelector("[data-vault-reach='orders']")?.textContent).toContain("Only the agents of orders that name it: 1 open now.");
  await click(button("Edit", head() ?? dom.host));
  expect(reach().getAttribute("aria-checked")).toBe("true");
  await click(reach());
  await click(button("Save"));
  expect(saves[1]).toEqual({ itemId: deploy.itemId, label: "DEPLOY_KEY", secret: true, reach: "all" });
});

it("starts every pasted variable as a secret, keeps Plain for the value it was chosen for only, and saves them so", async () => {
  await render("#/settings/project-vault?for=devbox/shop");
  const paste = (await openPlus()).find((m) => m.textContent === "Paste .env…");
  if (paste === undefined) throw new Error("no Paste .env item");
  await click(paste);
  const text = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text === null) throw new Error("no .env field");
  const kindOf = (name: string) => document.querySelector(`[role='group'][aria-label='${name} is'] [aria-pressed='true']`)?.textContent;
  await type(text, "DATABASE_URL=demo\nCOLOR=blue");
  expect([kindOf("DATABASE_URL"), kindOf("COLOR")]).toEqual(["Secret", "Secret"]);
  const group = document.querySelector("[role='group'][aria-label='COLOR is']");
  if (group === null) throw new Error("no COLOR choice");
  await click(button("Plain", group));
  expect([kindOf("DATABASE_URL"), kindOf("COLOR")]).toEqual(["Secret", "Plain"]);
  // The paste replaced: COLOR's new value starts as a secret again.
  await type(text, "COLOR=green");
  expect(kindOf("COLOR")).toBe("Secret");
  await type(text, "DATABASE_URL=demo\nCOLOR=blue");
  expect([kindOf("DATABASE_URL"), kindOf("COLOR")]).toEqual(["Secret", "Secret"]);
  await click(button("Plain", group));
  await click(button("Save 2"));
  expect(saves).toEqual([
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "DATABASE_URL", label: "DATABASE_URL", secret: true, fields: { value: "demo" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "COLOR", label: "COLOR", secret: false, fields: { value: "blue" } },
  ]);
});

it("virtualizes long vault lists instead of mounting every row into the DOM", async () => {
  const heightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  const offsetSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 52));
  try {
    const total = VAULT_VIRTUAL_OVER * 5;
    team = Array.from({ length: total }, (_, i) => ({
      ...amazon,
      itemId: `V${String(i).padStart(32, "0")}`,
      label: `Login ${i}`,
    }));
    await render("#/settings/vault");
    const mounted = dom.host.querySelectorAll("[data-vault-row]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThanOrEqual(VAULT_VIRTUAL_OVER);
  } finally {
    heightSpy.mockRestore();
    offsetSpy.mockRestore();
    rectSpy.mockRestore();
  }
});
