// @vitest-environment happy-dom
// Settings › Vault: its rows show only on a hub that serves it; it lists the team's logins, cards and addresses, a
// project's tab its variables; an item's fields are dots until Show, which goes through main (Touch ID there), and
// hide again when the window loses focus; Copy goes through main too, so the page never holds a copied value; Add sends
// the typed fields to main to seal, never to the hub, and names no scope; an item only its creator or an admin may
// show or change says so; items set aside for the person have a section of their own, only when there are some; an
// older hub's items are one list. A new item opens whatever the search shows; the trash has no add button and counts
// an item's days left; an activity row says "refused" once and names no id; an import or a pasted .env that hits an
// error keeps going with the rest, names what failed and retries only those, and updates variables the bot already has.
import { act, StrictMode, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { VaultAuditEntry, VaultImportCandidate, VaultItemSummary } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { IPC } from "../../../shared/channels";
import { parseRequest, type VaultCopyRequest, type VaultRevealRequest, type VaultSaveRequest } from "../../../shared/ipc";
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
/** What vault_list { trash } gives. */
let trashed: VaultItemSummary[];
/** What vault_get gives as an item's activity. */
let activity: VaultAuditEntry[];
/** The variables main refuses to save, by name. */
let unsavable: Set<string>;
/** Optional per-call override for vault.save (deferred saves, rejected IPC calls). */
let onSave: ((r: VaultSaveRequest, finish: () => Promise<CallOutcome>) => Promise<CallOutcome>) | undefined;
/** The person's 1Password: whether their token is saved, what a search finds, and the refs an import can't store. */
let onePassword: { token: boolean; found: VaultImportCandidate[]; fails: Set<string> };

let nextItem = 9;
beforeEach(() => {
  calls = [];
  saves = [];
  reveals = [];
  copies = [];
  nextItem = 9;
  card = undefined;
  team = [amazon, teamCard];
  bot = [stripe];
  trashed = [];
  activity = [{ n: 4, atMs: Date.parse(AT), action: "fill", outcome: "ok", data: { site: "amazon.com", fields: ["password"] } }];
  unsavable = new Set();
  onSave = undefined;
  onePassword = { token: false, found: [], fails: new Set() };
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) },
    copy: () => Promise.resolve(),
    vault: {
      save: (hubId: string, r: VaultSaveRequest): Promise<CallOutcome> => {
        const parsed = parseRequest(IPC.vaultSave, [hubId, r]);
        if (!parsed.ok) return Promise.reject(new Error(`${IPC.vaultSave}: invalid request. ${parsed.reason}`));
        const finish = (): Promise<CallOutcome> => {
          const name = r.envName ?? r.label ?? bot.find((x) => x.itemId === r.itemId)?.envName;
          if (name !== undefined && unsavable.has(name)) return Promise.resolve({ ok: false, error: { code: "unavailable", message: "The workspace didn't answer" } });
          if (
            r.itemId === undefined &&
            r.kind === "env" &&
            r.envName !== undefined &&
            bot.some((x) => x.kind === "env" && x.scope === "project" && x.machineId === r.machineId && x.projectId === r.projectId && x.meta.sink === undefined && x.envName === r.envName)
          ) {
            return Promise.resolve({ ok: false, error: { code: "invalid", message: `There is a variable ${r.envName} here already.`, fix: "Edit that one, or pick another name." } });
          }
          saves.push(r);
          const itemId = r.itemId ?? `V${String(nextItem++).padStart(32, "0")}`;
          const item = { ...amazon, itemId, label: r.label ?? r.envName ?? "" };
          if (r.kind !== "env") team = [...team, item];
          return Promise.resolve({ ok: true, output: { item } });
        };
        return onSave === undefined ? finish() : onSave(r, finish);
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
        const all = (i as { trash?: boolean }).trash === true ? trashed : i.machineId === undefined ? team : (i as { usable?: boolean }).usable === true ? [stripe, teamCard] : bot;
        return Promise.resolve({ ok: true, output: { items: all.filter((x) => i.kind === undefined || x.kind === i.kind) } });
      }
      if (tool === "vault_get") {
        const id = (input as { itemId: string }).itemId;
        const item = [...team, ...trashed, teamCard, stripe, oldCard, oldEnv, deploy, region].find((x) => x.itemId === id);
        return Promise.resolve({ ok: true, output: { item, activity } });
      }
      if (tool === "onepassword_get") return Promise.resolve({ ok: true, output: onePassword.token ? { token: { sealedOn: [{ machineId: "devbox", fingerprint: "0b5e55ed" }], savedAt: AT } } : {} });
      if (tool === "vault_import_search") return Promise.resolve({ ok: true, output: { items: onePassword.found } });
      if (tool === "vault_import") {
        const refs = (input as { refs: string[] }).refs;
        return Promise.resolve({
          ok: true,
          output: {
            items: refs.filter((r) => !onePassword.fails.has(r)).map(() => amazon),
            errors: refs.filter((r) => onePassword.fails.has(r)).map((ref) => ({ ref, message: "it couldn't be stored" })),
          },
        });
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
      <StrictMode>
        <UiProvider>
          <DataProvider layer={createDataLayer(hub)}>
            {page ?? (
              <SettingsSheet onClose={() => undefined} />
            )}
          </DataProvider>
        </UiProvider>
      </StrictMode>,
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
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "DATABASE_URL", secret: true, fields: { value: "demo" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "COLOR", secret: false, fields: { value: "blue" } },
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

const menuItem = async (text: string) => {
  const found = (await openPlus()).find((m) => m.textContent === text);
  if (found === undefined) throw new Error(`no ${text} item`);
  await click(found);
};
const search = () => {
  const el = dom.host.querySelector<HTMLInputElement>("input[aria-label='Search the vault']");
  if (el === null) throw new Error("no search field");
  return el;
};

it("opens an item just added even when the search or the kind filter hides its row", async () => {
  await render("#/settings/vault");
  await type(search(), "Visa");
  await menuItem("Login");
  await type(fieldByLabel("Websites"), "github.com");
  await type(fieldByLabel("User name"), "sam");
  await type(fieldByLabel("Password"), CANARY);
  await click(button("Add"));
  for (let i = 0; i < 3; i++) await settle();
  // The search still shows only the card, and the new login's page is open.
  expect(search().value).toBe("Visa");
  expect(head()?.textContent).toContain("github.com");
  expect(panel()).not.toBeNull();
});

it("offers no add button in the trash, and counts an item's days left there", async () => {
  const DAY = 86_400_000;
  trashed = [{ ...amazon, itemId: "V00000000000000000000000000000008", label: "Old shop", deletedMs: Date.now() - 29 * DAY - 3_600_000 }];
  await render("#/settings/vault");
  expect(() => button("Add to the vault")).not.toThrow();
  await click(button("Trash"));
  expect(dom.host.textContent).toContain("Old shop");
  expect(() => button("Add to the vault")).toThrow();
  await openRow("Old shop");
  expect(panel()?.textContent).toContain("Gone for good within a day.");
  expect(panel()?.textContent).not.toMatch(/Gone for good on/u);
  await click(button("Back to Vault"));
  await click(button("Back to the vault"));
  expect(() => button("Add to the vault")).not.toThrow();
});

it("says a refused fill once, and names an agent by its title or as an agent, never by an id", async () => {
  activity = [
    { n: 6, atMs: Date.parse(AT), action: "fill_refused", outcome: "refused", taskId: "T4242", data: { site: "amazon.co.uk", message: "amazon.co.uk isn't one of its sites", by: "task:T4242" } },
    { n: 5, atMs: Date.parse(AT), action: "reveal", outcome: "ok", data: { by: "human:Sam's laptop" } },
  ];
  await render("#/settings/vault");
  await openRow("Amazon");
  const text = panel()?.textContent ?? "";
  expect(text.match(/refused/giu)).toHaveLength(1);
  expect(text).toContain("An agent");
  expect(text).toContain("Sam's laptop");
  expect(text).not.toContain("T4242");
});

it("keeps an import's results when some items fail, with only those still ticked", async () => {
  onePassword = {
    token: true,
    found: [
      { ref: "op://Agents/github", title: "GitHub", kind: "login", vault: "Agents" },
      { ref: "op://Agents/stripe", title: "Stripe", kind: "login", vault: "Agents" },
    ],
    fails: new Set(["op://Agents/stripe"]),
  };
  await render("#/settings/vault");
  await menuItem("Import from 1Password…");
  const field = document.querySelector<HTMLInputElement>("input[aria-label='Search 1Password']");
  if (field === null) throw new Error("no 1Password search");
  await type(field, "s");
  await click(button("Search"));
  await click(button("Import 2"));
  const group = document.querySelector<HTMLElement>("[role='group'][aria-label='1Password items']");
  // Both results are still there: GitHub imported and unticked, Stripe ticked for another try.
  expect(group?.textContent).toContain("GitHub");
  expect(group?.textContent).toContain("imported");
  expect(group?.textContent).toContain("Stripe");
  expect(document.querySelector("[role='alert']")?.textContent).toBe("Stripe: it couldn't be stored");
  await click(button("Import 1"));
  expect(calls.filter((c) => c.tool === "vault_import").map((c) => (c.input as { refs: string[] }).refs)).toEqual([["op://Agents/github", "op://Agents/stripe"], ["op://Agents/stripe"]]);
});

it("names the page a missing 1Password token is added on", async () => {
  await render("#/settings/vault");
  await menuItem("Import from 1Password…");
  expect(() => button("Open Account")).not.toThrow();
  expect(document.body.textContent).toContain("Settings › Account › 1Password");
  expect(document.body.textContent).not.toContain("Open Accounts");
});

it("keeps saving the rest of a pasted .env when some lines fail, names what failed, and retries only those", async () => {
  unsavable = new Set(["TWO", "FOUR"]);
  await render("#/settings/project-vault?for=devbox/shop");
  await menuItem("Paste .env…");
  const text = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text === null) throw new Error("no .env field");
  await type(text, "ONE=1\nTWO=2\nTHREE=3\nFOUR=4");
  await click(button("Save 4"));
  expect(saves.map((r) => r.envName)).toEqual(["ONE", "THREE"]);
  expect(document.querySelector("[role='alert']")?.textContent).toBe("TWO, FOUR: The workspace didn't answer\nSaved 2 variables.");
  const rows = [...document.querySelectorAll("[role='list'][aria-label='Variables'] [role='listitem']")].map((r) => r.textContent);
  expect(rows.map((r) => r.endsWith("Saved"))).toEqual([true, false, true, false]);
  // The same paste again sends only the two that failed.
  unsavable = new Set();
  await click(button("Save 2"));
  expect(saves.map((r) => r.envName)).toEqual(["ONE", "THREE", "TWO", "FOUR"]);
  expect(document.querySelector("textarea[aria-label='.env contents']")).toBeNull();
});

it("updates a bot's existing variable when pasted, keeping its other settings, without touching shared, order or file items", async () => {
  const shared: VaultItemSummary = { ...stripe, itemId: "V00000000000000000000000000000010", machineId: "devbox", projectId: "billing", label: "TAX_API_KEY", envName: "TAX_API_KEY" };
  const orderVar: VaultItemSummary = { ...stripe, itemId: "V00000000000000000000000000000011", scope: "order", workstreamId: "W7", label: "ORDER_KEY", envName: "ORDER_KEY" };
  const fileSink: VaultItemSummary = {
    ...stripe,
    itemId: "V00000000000000000000000000000012",
    label: "DATABASE_URL",
    envName: "sink:env:devbox:/srv/.env:DATABASE_URL",
    meta: { source: { kind: "typed" }, secret: true, sink: { kind: "env", machineId: "devbox", path: "/srv/.env" } },
  };
  const sharedOwn: VaultItemSummary = { ...deploy, meta: { ...deploy.meta, usedBy: "all" } };
  bot = [sharedOwn, shared, orderVar, fileSink];
  unsavable = new Set(["NEW"]);
  await render("#/settings/project-vault?for=devbox/shop");
  await menuItem("Paste .env…");
  const text = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text === null) throw new Error("no .env field");
  await type(text, "DEPLOY_KEY=rotated\nTAX_API_KEY=mine\nORDER_KEY=bot-level\nDATABASE_URL=db\nNEW=4");
  await click(button("Save 5"));
  expect(saves).toEqual([
    { itemId: deploy.itemId, secret: true, fields: { value: "rotated" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "TAX_API_KEY", secret: true, fields: { value: "mine" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "ORDER_KEY", secret: true, fields: { value: "bot-level" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "DATABASE_URL", secret: true, fields: { value: "db" } },
  ]);
  // Editing a variable this paste just created, before the list updates, still updates that item by id.
  unsavable = new Set();
  await type(text, "DEPLOY_KEY=rotated\nTAX_API_KEY=mine-2\nORDER_KEY=bot-level\nDATABASE_URL=db\nNEW=4");
  await click(button("Save 2"));
  expect(saves.slice(4)).toEqual([
    { itemId: "V00000000000000000000000000000009", secret: true, fields: { value: "mine-2" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "NEW", secret: true, fields: { value: "4" } },
  ]);
  expect(document.querySelector("textarea[aria-label='.env contents']")).toBeNull();
});

it("stops saving remaining pasted variables when the dialog is cancelled mid-batch", async () => {
  let release: (() => void) | undefined;
  onSave = (r, finish) =>
    r.envName === "ONE"
      ? new Promise<CallOutcome>((resolve) => {
          release = () => void finish().then(resolve);
        })
      : finish();
  await render("#/settings/project-vault?for=devbox/shop");
  await menuItem("Paste .env…");
  const text = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text === null) throw new Error("no .env field");
  await type(text, "ONE=1\nSTRIPE_KEY=replaced");
  await click(button("Save 2"));
  expect(release).toBeDefined();
  await click(button("Cancel"));
  expect(document.querySelector("textarea[aria-label='.env contents']")).toBeNull();
  await act(async () => {
    release?.();
    await Promise.resolve();
  });
  await settle();
  expect(saves).toHaveLength(1);
  expect(saves[0]?.envName).toBe("ONE");
});

it("locks each pasted variable's Secret/Plain choice while saving so it matches what is sent", async () => {
  let release: (() => void) | undefined;
  onSave = (r, finish) =>
    r.envName === "ONE"
      ? new Promise<CallOutcome>((resolve) => {
          release = () => void finish().then(resolve);
        })
      : finish();
  await render("#/settings/project-vault?for=devbox/shop");
  await menuItem("Paste .env…");
  const text = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text === null) throw new Error("no .env field");
  await type(text, "ONE=1\nSTRIPE_KEY=replaced");
  const group = document.querySelector("[role='group'][aria-label='STRIPE_KEY is']");
  if (group === null) throw new Error("no STRIPE_KEY choice");
  await click(button("Plain", group));
  await click(button("Save 2"));
  const secretBtn = button("Secret", group);
  expect(secretBtn.disabled).toBe(true);
  await click(secretBtn);
  expect(secretBtn.getAttribute("aria-pressed")).toBe("false");
  await act(async () => {
    release?.();
    await Promise.resolve();
  });
  await settle();
  expect(saves[1]).toEqual({ itemId: stripe.itemId, secret: false, fields: { value: "replaced" } });
});

it("saves valid 121-to-128-character pasted variable names through desktop IPC, and handles a rejected save without stopping the rest", async () => {
  const long121 = "A".repeat(121);
  const long128 = "B".repeat(128);
  const existingLong: VaultItemSummary = { ...stripe, itemId: "V00000000000000000000000000000013", label: long121, envName: long121 };
  bot = [existingLong];
  await render("#/settings/project-vault?for=devbox/shop");
  await menuItem("Paste .env…");
  const text = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text === null) throw new Error("no .env field");
  await type(text, `ONE=1\n${long121}=updated\n${long128}=created`);
  await click(button("Save 3"));
  expect(document.querySelector("textarea[aria-label='.env contents']")).toBeNull();
  expect(saves).toEqual([
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: "ONE", secret: true, fields: { value: "1" } },
    { itemId: existingLong.itemId, secret: true, fields: { value: "updated" } },
    { kind: "env", scope: "project", machineId: "devbox", projectId: "shop", envName: long128, secret: true, fields: { value: "created" } },
  ]);

  // A rejected save promise on one row still saves the rest, clears Saving…, and lets Save retry only the failed row.
  let failTwo = true;
  onSave = (r, finish) => (failTwo && r.envName === "TWO" ? Promise.reject(new Error("IPC channel closed")) : finish());
  saves = [];
  await menuItem("Paste .env…");
  const text2 = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='.env contents']");
  if (text2 === null) throw new Error("no .env field");
  await type(text2, "ONE=1\nTWO=2\nTHREE=3");
  await click(button("Save 3"));
  expect(saves.map((r) => r.envName)).toEqual(["ONE", "THREE"]);
  expect(document.querySelector("[role='alert']")?.textContent).toBe("TWO: IPC channel closed\nSaved 2 variables.");
  expect(button("Save 1").disabled).toBe(false);
  failTwo = false;
  await click(button("Save 1"));
  expect(saves.map((r) => r.envName)).toEqual(["ONE", "THREE", "TWO"]);
  expect(document.querySelector("textarea[aria-label='.env contents']")).toBeNull();
});
