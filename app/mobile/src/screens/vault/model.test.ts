import { describe, expect, it } from "vitest";
import { auditLine, check, countryName, emptyDraft, givenTo, hasReach, NOT_CHANGED, NOT_SHOWN, offWhy, reachOf, reachSent, reachWords, sections, toggleCleared, type Draft } from "./model";
import type { VaultAuditEntry, VaultItemSummary } from "./types";

/** An item's metadata as the hub sends it: what it holds, and where it came from. */
const m = (meta: Omit<VaultItemSummary["meta"], "source">): VaultItemSummary["meta"] => ({ source: { kind: "typed" }, ...meta });

const NOW = new Date("2026-11-09T12:00:00Z");

const item = (over: Partial<VaultItemSummary>): VaultItemSummary => ({
  itemId: "V1",
  kind: "login",
  scope: "hub",
  label: "Shop",
  meta: m({}),
  createdMs: 0,
  updatedMs: 0,
  updatedBy: "human:phone",
  version: 1,
  canEdit: true,
  canReveal: true,
  ...over,
});

const draft = (kind: Draft["kind"], over: Partial<Draft> = {}, fields: Record<string, string> = {}): Draft => ({ ...emptyDraft(kind), ...over, fields });

describe("who may show, change or delete an item", () => {
  it("is its creator or an admin, as the hub says; anyone else reads why", () => {
    expect(offWhy(item({ canReveal: true, canEdit: true }))).toEqual({ show: undefined, change: undefined });
    expect(offWhy(item({ canReveal: false, canEdit: false }))).toEqual({ show: NOT_SHOWN, change: NOT_CHANGED });
    expect(NOT_SHOWN).toBe("Only its creator or an admin can show it. Agents still fill it.");
    // A plain variable shows to everyone, but only its creator or an admin changes it.
    expect(offWhy(item({ kind: "env", canReveal: true, canEdit: false }))).toEqual({ show: undefined, change: NOT_CHANGED });
  });
});

describe("a form, checked", () => {

  it("sends only the fields typed on an edit, so the rest stay as they are", () => {
    expect(check(draft("card", { label: "Work" }, { cvc: "999" }), true, NOW)).toEqual({ ok: true, value: { secret: { cvc: "999" }, label: "Work", sites: [] } });
    expect(check(draft("login", { label: "Amazon" }), true, NOW)).toEqual({ ok: true, value: { secret: {}, label: "Amazon", sites: [] } });
    expect(check(draft("env", { envName: "K" }), true, NOW)).toEqual({ ok: true, value: { secret: {}, label: "K", sites: [], envName: "K", secretEnv: true } });
  });

  it("takes away a field marked to go on an edit, by sending it empty, and only what an item can do without", () => {
    const moved = toggleCleared(toggleCleared(draft("address", { label: "Home" }, { line2: "Apt 4" }), "line2"), "organization");
    expect(moved.fields.line2).toBe("");
    expect(check(moved, true, NOW)).toEqual({ ok: true, value: { secret: { line2: "", organization: "" }, label: "Home", sites: [] } });
    const login = toggleCleared(draft("login", { label: "Shop" }), "totp");
    expect(check(login, true, NOW)).toEqual({ ok: true, value: { secret: { totp: "" }, label: "Shop", sites: [] } });
    // Undo keeps it; a field typed into again is sent as typed; a street can't be cleared; a new item clears nothing.
    expect(check(toggleCleared(login, "totp"), true, NOW)).toEqual({ ok: true, value: { secret: {}, label: "Shop", sites: [] } });
    expect(check({ ...login, fields: { totp: "JBSWY3DPEHPK3PXP" }, cleared: [] }, true, NOW)).toMatchObject({ ok: true, value: { secret: { totp: "JBSWY3DPEHPK3PXP" } } });
    expect(check({ ...draft("address", { label: "Home" }), cleared: ["line1", "city"] }, true, NOW)).toEqual({ ok: true, value: { secret: {}, label: "Home", sites: [] } });
    expect(check({ ...draft("login", { sites: "x.com" }, { password: "p" }), cleared: ["notes"] }, false, NOW)).toMatchObject({ ok: true, value: { secret: { password: "p" } } });
  });

  it("checks a variable's name and keeps its value exactly", () => {
    expect(check(draft("env", { envName: "API_KEY", secret: false }, { value: " v " }), false, NOW)).toEqual({ ok: true, value: { secret: { value: " v " }, label: "API_KEY", sites: [], envName: "API_KEY", secretEnv: false } });
    expect(check(draft("env", { envName: "ANTHROPIC_API_KEY" }, { value: "sk-bot" }), false, NOW)).toEqual({ ok: true, value: { secret: { value: "sk-bot" }, label: "ANTHROPIC_API_KEY", sites: [], envName: "ANTHROPIC_API_KEY", secretEnv: true } });
    expect(check(draft("env", { envName: "HOME" }, { value: "x" }), false, NOW)).toEqual({ ok: false, problem: "fleetd sets HOME itself." });
    expect(check(draft("env", { envName: "FLEETD_THREAD_ID" }, { value: "x" }), false, NOW)).toEqual({ ok: false, problem: "fleetd sets FLEETD_THREAD_ID itself." });
    expect(check(draft("env", { envName: "K" }), false, NOW)).toEqual({ ok: false, problem: "Give it a value." });
    expect(check(draft("env", { envName: "K" }, { value: "a\u0000b" }), false, NOW)).toMatchObject({ ok: false });
  });
});

describe("given to", () => {
  const variable = (meta: Record<string, unknown>, scope = "project") => ({ kind: "env" as const, scope, meta }) as never;

  it("is a bot's own secret variable's: every agent unless it is kept for the orders that name it", () => {
    expect(hasReach(variable({ secret: true }))).toBe(true);
    expect(hasReach(variable({ secret: false }))).toBe(false);
    expect(hasReach(variable({ secret: true }, "workstream"))).toBe(false);
    expect(hasReach(variable({ secret: true, sink: { file: "key.json" } }))).toBe(false);
    expect(reachWords(reachOf(variable({ secret: true })))).toBe("Every agent");
    expect(reachWords(reachOf(variable({ secret: true, orders: [] })))).toBe("Named orders only");
    expect(givenTo(variable({ secret: true }))).toBe("Every agent of the bots that use it.");
    expect(givenTo(variable({ secret: true, orders: [] }))).toBe("Only the agents of orders that name it: none open now.");
    expect(givenTo(variable({ secret: true, orders: ["W7"] }))).toBe("Only the agents of orders that name it: 1 open now.");
    expect(givenTo(variable({ secret: true, orders: ["W7", "W9"] }))).toBe("Only the agents of orders that name it: 2 open now.");
  });

  it("is sent with a save only when it changes, and a plain variable is every agent's", () => {
    expect(emptyDraft("env").reach).toBe("all");
    expect(reachSent({ secret: true, reach: "all" }, undefined)).toBeUndefined();
    expect(reachSent({ secret: true, reach: "orders" }, undefined)).toBe("orders");
    expect(reachSent({ secret: true, reach: "orders" }, variable({ secret: true, orders: ["W7"] }))).toBeUndefined();
    expect(reachSent({ secret: true, reach: "all" }, variable({ secret: true, orders: [] }))).toBe("all");
    expect(reachSent({ secret: false, reach: "orders" }, variable({ secret: true, orders: [] }))).toBe("all");
    expect(reachSent({ secret: false, reach: "orders" }, undefined)).toBeUndefined();
  });
});

describe("activity", () => {
  const name = (m: string, p: string) => (p === "p1" ? "Nova" : undefined);
  const entry: VaultAuditEntry = { n: 1, atMs: 0, itemId: "V1", action: "fill", outcome: "ok", data: {} };

  it("says what happened, where and for which bot, never a value", () => {
    expect(auditLine({ ...entry, action: "fill", machineId: "devbox", projectId: "p1", data: { site: "amazon.com", fields: ["password"] } }, name)).toEqual({ title: "Filled", detail: "amazon.com, Nova" });
    expect(auditLine({ ...entry, action: "reveal", data: {} }, name)).toEqual({ title: "Shown", detail: undefined });
    expect(auditLine({ ...entry, action: "fill_refused", outcome: "refused", data: { site: "amaz0n.com", message: "not one of its sites" } }, name)).toEqual({ title: "Fill refused", detail: "amaz0n.com, Not one of its sites" });
    expect(auditLine({ ...entry, action: "some_new_thing" }, name).title).toBe("Some new thing");
  });
});

describe("sections & countryName", () => {
  it("groups, sorts, filters case-insensitively and excludes deleted items in one pass", () => {
    const list: VaultItemSummary[] = [
      item({ itemId: "1", kind: "login", label: "Zebra", meta: m({ sites: ["zebra.io"] }) }),
      item({ itemId: "2", kind: "login", label: "Amazon", meta: m({ sites: ["amazon.com"] }) }),
      item({ itemId: "3", kind: "login", label: "Deleted", deletedMs: 123 }),
      item({ itemId: "4", kind: "card", label: "Corp Visa", meta: m({ brand: "Visa", last4: "4242" }) }),
      item({ itemId: "5", kind: "address", label: "Berlin Office", meta: m({ country: "DE" }) }),
    ];
    const all = sections(list, "");
    expect(all.map((s) => s.kind)).toEqual(["login", "card", "address"]);
    expect(all[0]!.items.map((x) => x.label)).toEqual(["Amazon", "Zebra"]);
    expect(sections(list, "  AMAz ").map((s) => s.items.map((x) => x.itemId))).toEqual([["2"]]);
    expect(sections(list, "4242").map((s) => s.items.map((x) => x.itemId))).toEqual([["4"]]);
    expect(sections(list, "germany").map((s) => s.items.map((x) => x.itemId))).toEqual([["5"]]);
    expect(countryName("de")).toBe(countryName("DE"));
  });
});
