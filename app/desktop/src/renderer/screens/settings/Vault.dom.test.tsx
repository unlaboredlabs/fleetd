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
import { openOption, OPTIONS } from "./search";
import { preloadSettingsTab } from "./SettingsScreen";
import { SettingsSheet } from "./SettingsSheet";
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

let calls: Array<{ tool: string; input: unknown }>;
let saves: VaultSaveRequest[];
let reveals: VaultRevealRequest[];
let copies: VaultCopyRequest[];
let card: { ref: string; label?: string; brand?: string; last4?: string } | undefined;
/** What vault_list {} gives: the team's items, and those set aside for the caller. */
let team: VaultItemSummary[];
const TEAM = ["vault", "vault_team"];

beforeEach(() => {
  calls = [];
  saves = [];
  reveals = [];
  copies = [];
  card = undefined;
  team = [amazon, teamCard];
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
        const all = i.machineId === undefined ? team : (i as { usable?: boolean }).usable === true ? [stripe, teamCard] : [stripe];
        return Promise.resolve({ ok: true, output: { items: all.filter((x) => i.kind === undefined || x.kind === i.kind) } });
      }
      if (tool === "vault_get") {
        const id = (input as { itemId: string }).itemId;
        const item = [amazon, teamCard, stripe, oldCard, oldEnv].find((x) => x.itemId === id);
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

it("opens an item as its own page in the list's place, and Back finds the list as it was left: its search and the row", async () => {
  await render("#/settings/vault");
  const search = dom.host.querySelector<HTMLInputElement>("input[aria-label='Search the vault']");
  if (search === null) throw new Error("no search");
  await type(search, "Ama");
  // A person's click focuses the row it opens.
  dom.host.querySelector<HTMLElement>("[data-vault-row][aria-label='Amazon'] button")?.focus();
  await openRow("Amazon");
  // The item's page, with the list hidden behind it, never unfolded above or below it.
  expect(panel()).not.toBeNull();
  expect(search.closest("[hidden]")).not.toBeNull();
  expect(head()?.textContent).toContain("Amazon");
  await click(button("Back to Vault"));
  expect(panel()).toBeNull();
  expect(search.closest("[hidden]")).toBeNull();
  expect(search.value).toBe("Ama");
  expect(document.activeElement?.closest("[data-vault-row]")?.getAttribute("aria-label")).toBe("Amazon");
});

it("goes back to the list when the open page is asked for again: its row in the sidebar, or the page in search", async () => {
  await render("#/settings/vault");
  const sidebar = document.querySelector<HTMLElement>("nav[aria-label='Settings']");
  if (sidebar === null) throw new Error("no sidebar");
  await openRow("Amazon");
  expect(panel()).not.toBeNull();
  await click(button("Vault", sidebar));
  expect(panel()).toBeNull();
  expect(window.location.hash).toBe("#/settings/vault");
  const page = OPTIONS.find((o) => o.key === "vault");
  if (page === undefined) throw new Error("no Vault in search");
  await openRow("Amazon");
  expect(panel()).not.toBeNull();
  await act(async () => {
    openOption(page);
    await Promise.resolve();
  });
  for (let i = 0; i < 3; i++) await settle();
  expect(panel()).toBeNull();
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
