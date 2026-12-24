import { describe, expect, it } from "vitest";
import type { VaultItemSummary } from "../../../shared/contracts";
import { check, draftOf, emptyDraft, givenTo, hasReach, reachOf, reachSent, reachWords } from "./vaultModel";

const NOW = new Date("2026-11-09T12:00:00Z");

const item = (over: Partial<VaultItemSummary>): VaultItemSummary => ({
  itemId: "V00000000000000000000000000000001",
  kind: "login",
  scope: "person",
  label: "Amazon",
  meta: { source: { kind: "typed" }, sites: ["amazon.com"], fields: ["username", "password"] },
  canEdit: true,
  canReveal: true,
  createdMs: 0,
  updatedMs: 0,
  updatedBy: "human:laptop",
  version: 1,
  ...over,
});

describe("logins, addresses and variables", () => {

  it("needs a login's site, keeps its password exactly as typed, and names it after its site", () => {
    expect(check({ ...emptyDraft("login"), fields: { password: "x" } }, false, NOW)).toEqual({ ok: false, problem: "Add the website it signs in to." });
    expect(check({ ...emptyDraft("login"), sites: "https://github.com/login", fields: { username: " sam ", password: " p a ss " } }, false, NOW)).toEqual({
      ok: true,
      value: { fields: { username: "sam", password: " p a ss " }, label: "github.com", sites: ["github.com"] },
    });
  });

  it("clears a field on an edit only when asked, as \"\", and never a card's number or an address's street", () => {
    const login = { ...draftOf(item({})), cleared: ["totp", "notes"], fields: { password: "new" } };
    expect(check(login, true, NOW)).toEqual({ ok: true, value: { fields: { password: "new", totp: "", notes: "" }, label: "Amazon", sites: ["amazon.com"] } });
    // Left empty without Clear: unchanged, so not sent at all.
    expect(check({ ...draftOf(item({})), fields: {} }, true, NOW)).toEqual({ ok: true, value: { fields: {}, label: "Amazon", sites: ["amazon.com"] } });
    const address = { ...draftOf(item({ kind: "address", label: "Home", meta: { source: { kind: "typed" }, country: "DE" } })), cleared: ["line2", "line1", "country"] };
    expect(check(address, true, NOW)).toEqual({ ok: true, value: { fields: { line2: "" }, label: "Home", sites: [] } });
    const card = { ...draftOf(item({ kind: "card", label: "Visa", meta: { source: { kind: "typed" }, brand: "visa", last4: "4242" } })), cleared: ["number", "cvc"] };
    expect(check(card, true, NOW)).toEqual({ ok: true, value: { fields: { cvc: "" }, label: "Visa", sites: [] } });
  });

  it("keeps a secret variable's value when an edit makes it plain without a new one, and sends an emptied plain one", () => {
    const secret = item({ kind: "env", label: "KEY", envName: "KEY", meta: { source: { kind: "typed" }, secret: true } });
    expect(check({ ...draftOf(secret), secret: false }, true, NOW)).toEqual({ ok: true, value: { fields: {}, label: "KEY", sites: [], secret: false } });
    expect(check({ ...draftOf(secret), secret: false, fields: { value: "v2" } }, true, NOW)).toEqual({ ok: true, value: { fields: { value: "v2" }, label: "KEY", sites: [], secret: false } });
    const plain = item({ kind: "env", label: "REGION", envName: "REGION", value: "eu", meta: { source: { kind: "typed" }, secret: false } });
    expect(check({ ...draftOf(plain), fields: { value: "" } }, true, NOW)).toEqual({ ok: true, value: { fields: { value: "" }, label: "REGION", sites: [], secret: false } });
    // A new plain variable may be empty.
    expect(check({ ...emptyDraft("env"), envName: "EMPTY", secret: false }, false, NOW)).toEqual({ ok: true, value: { fields: { value: "" }, label: "EMPTY", sites: [], envName: "EMPTY", secret: false } });
  });
});

describe("given to", () => {
  const variable = (meta: Omit<VaultItemSummary["meta"], "source">, over: Partial<VaultItemSummary> = {}) =>
    item({ kind: "env", scope: "project", machineId: "devbox", projectId: "p1", label: "STRIPE_KEY", envName: "STRIPE_KEY", meta: { ...meta, source: { kind: "typed" } }, ...over });

  it("only a bot's own secret variable has one, and it reads in two words", () => {
    const every = variable({ secret: true });
    const named = variable({ secret: true, orders: ["W7"] });
    expect([hasReach(every), reachOf(every), reachWords(reachOf(every))]).toEqual([true, "all", "Every agent"]);
    expect([hasReach(named), reachOf(named), reachWords(reachOf(named))]).toEqual([true, "orders", "Named orders only"]);
    expect(reachOf(variable({ secret: true, orders: [] }))).toBe("orders");
    expect(hasReach(variable({ secret: false }))).toBe(false);
    expect(hasReach(variable({ secret: true }, { scope: "order", workstreamId: "W7" }))).toBe(false);
    expect(hasReach(variable({ secret: true, sink: { kind: "env", machineId: "devbox", path: "/srv/app.env" } }))).toBe(false);
    expect(givenTo(every)).toBe("Every agent of the bots that use it.");
    expect(givenTo(variable({ secret: true, orders: [] }))).toBe("Only the agents of orders that name it: none open now.");
    expect(givenTo(named)).toBe("Only the agents of orders that name it: 1 open now.");
  });

  it("a new variable is every agent's unless said, an edit keeps what it had, and a plain one is every agent's", () => {
    const typed = emptyDraft("env");
    expect(reachSent(typed, undefined)).toBeUndefined();
    expect(reachSent({ ...typed, reach: "orders" }, undefined)).toBe("orders");
    expect(reachSent({ ...typed, reach: "orders", secret: false }, undefined)).toBeUndefined();
    const named = variable({ secret: true, orders: ["W7"] });
    expect(draftOf(named).reach).toBe("orders");
    expect(reachSent(draftOf(named), named)).toBeUndefined();
    expect(reachSent({ ...draftOf(named), reach: "all" }, named)).toBe("all");
    expect(reachSent({ ...draftOf(named), secret: false }, named)).toBe("all");
    const every = variable({ secret: true });
    expect(reachSent(draftOf(every), every)).toBeUndefined();
    expect(reachSent({ ...draftOf(every), reach: "orders" }, every)).toBe("orders");
  });
});

describe("tokens", () => {
  const token = item({ scope: "hub", label: "Linear API key", meta: { source: { kind: "typed" }, sites: [], fields: ["password"] } });

  it("needs only a name and the token, no website, and saves it as a login with no site", () => {
    expect(check({ ...emptyDraft("token"), label: "Linear API key", fields: { password: " lin_api_123\n" } }, false, NOW)).toEqual({
      ok: true,
      value: { fields: { password: "lin_api_123" }, label: "Linear API key", sites: [] },
    });
    expect(check({ ...emptyDraft("token"), label: "Linear API key" }, false, NOW)).toEqual({ ok: false, problem: "Paste the token." });
    expect(check({ ...emptyDraft("token"), fields: { password: "x" } }, false, NOW)).toEqual({ ok: false, problem: "Give it a name." });
    // An edit with the token left empty keeps it.
    expect(check({ ...draftOf(token), label: "Linear (work)" }, true, NOW)).toEqual({ ok: true, value: { fields: {}, label: "Linear (work)", sites: [] } });
  });
});
