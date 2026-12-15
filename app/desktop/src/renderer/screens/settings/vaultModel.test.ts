import { describe, expect, it } from "vitest";
import type { VaultItemSummary } from "../../../shared/contracts";
import { check, draftOf, emptyDraft } from "./vaultModel";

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
