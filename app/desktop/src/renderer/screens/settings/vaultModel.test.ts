import { describe, expect, it } from "vitest";
import type { VaultAuditEntry, VaultItemSummary } from "../../../shared/contracts";
import { auditLine, usedByAfter, check, draftOf, emptyDraft } from "./vaultModel";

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

const names = (m: string, p: string) => (m === "devbox" && p === "shop" ? "Shop" : undefined);

describe("cards", () => {

  it("on an edit sends only what was typed, so the stored number stays unseen and unchanged", () => {
    const edit = { ...draftOf(item({ kind: "card", label: "Visa (Personal)", meta: { source: { kind: "typed" }, brand: "visa", last4: "4242" } })), fields: { cvc: "999" } };
    expect(check(edit, true, NOW)).toEqual({ ok: true, value: { fields: { cvc: "999" }, label: "Visa (Personal)", sites: [] } });
  });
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

  it("opens a plain variable's form with its value, a secret's empty", () => {
    expect(draftOf(item({ kind: "env", envName: "REGION", label: "REGION", value: "eu", meta: { source: { kind: "typed" }, secret: false } })).fields).toEqual({ value: "eu" });
    expect(draftOf(item({ kind: "env", envName: "KEY", label: "KEY", meta: { source: { kind: "typed" }, secret: true } })).fields).toEqual({});
  });
});

describe("activity and errors", () => {
  const entry = (over: Partial<VaultAuditEntry>): VaultAuditEntry => ({ n: 1, atMs: 0, action: "fill", outcome: "ok", data: {}, ...over });

  it("says a use in words, where and by whom, and why a refusal was refused, never a value", () => {
    expect(auditLine(entry({ data: { site: "amazon.com", fields: ["password"] }, machineId: "devbox", projectId: "shop", taskId: "T7" }), names)).toEqual({
      title: "Filled",
      detail: "amazon.com · password · Shop · T7",
    });
    expect(auditLine(entry({ action: "fill_refused", outcome: "refused", data: { site: "amaz0n.com", message: "not one of its sites" } }), names)).toEqual({
      title: "Fill refused",
      detail: "amaz0n.com · not one of its sites",
    });
    expect(auditLine(entry({ action: "reveal", data: { by: "human:laptop" } }), names)).toEqual({ title: "Shown", detail: "laptop" });
    expect(auditLine(entry({ action: "reveal", outcome: "refused", data: { message: "only its creator or an admin can show it" } }), names)).toEqual({
      title: "Show refused",
      detail: "only its creator or an admin can show it",
    });
  });
});

describe("Used by", () => {
  const blog = { machineId: "devbox", projectId: "blog" };

  it("a pick: this bot, all bots, or a bot ticked and unticked", () => {
    expect(usedByAfter("all", "bot")).toEqual([]);
    expect(usedByAfter("bot", "all")).toBe("all");
    expect(usedByAfter("bot", blog)).toEqual([blog]);
    expect(usedByAfter([blog], blog)).toEqual([]);
    expect(usedByAfter("all", blog)).toEqual([blog]);
  });
});
