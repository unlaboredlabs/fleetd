import { describe, expect, it } from "vitest";
import { auditLine, sharedFrom, shareable, usedByAfter, usedByOf, uses, brandOf, check, copyText, cvcOk, emptyDraft, envNameProblem, expired, groupNumber, hostOf, luhn, importOutcome, moveTargets, NOT_CHANGED, NOT_SHOWN, offWhy, parseDotenv, parseExpiry, presentFields, rowLine, sections, titleOf, shownFields, sitesOf, teamVault, toggleCleared, typeExpiry, utf8Bytes, vaultShown, type Draft } from "./model";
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

describe("a card's number", () => {
  it("passes Luhn only when it is one", () => {
    expect(luhn("4242424242424242")).toBe(true);
    expect(luhn("4242424242424241")).toBe(false);
    expect(luhn("378282246310005")).toBe(true);
    expect(luhn("1234")).toBe(false);
    expect(luhn("4242 4242 4242 4242")).toBe(false);
  });

  it("tells the brand from its first digits", () => {
    expect(brandOf("4242")).toBe("Visa");
    expect(brandOf("5555 5555")).toBe("Mastercard");
    expect(brandOf("2223003122003222")).toBe("Mastercard");
    expect(brandOf("3782")).toBe("Amex");
    expect(brandOf("6011")).toBe("Discover");
    expect(brandOf("3530")).toBe("JCB");
    expect(brandOf("")).toBeUndefined();
    expect(brandOf("9")).toBeUndefined();
  });

  it("is grouped as it's printed, Amex 4-6-5", () => {
    expect(groupNumber("4242424242424242")).toBe("4242 4242 4242 4242");
    expect(groupNumber("378282246310005")).toBe("3782 822463 10005");
    expect(groupNumber("42-42")).toBe("4242");
  });

  it("takes a 3 or 4 digit code, 4 for Amex", () => {
    expect(cvcOk("123", "Visa")).toBe(true);
    expect(cvcOk("123", "Amex")).toBe(false);
    expect(cvcOk("1234", "Amex")).toBe(true);
    expect(cvcOk("12", undefined)).toBe(false);
  });
});

describe("a card's expiry", () => {
  it("reads MM/YY in the ways people type it", () => {
    expect(parseExpiry("04/28")).toEqual({ month: "04", year: "28" });
    expect(parseExpiry("0428")).toEqual({ month: "04", year: "28" });
    expect(parseExpiry("4/2028")).toEqual({ month: "04", year: "28" });
    expect(parseExpiry("13/28")).toBeUndefined();
    expect(parseExpiry("04")).toBeUndefined();
  });

  it("puts the slash in while it's typed, and a backspace over it takes the month's digit", () => {
    expect(typeExpiry("0", "")).toBe("0");
    expect(typeExpiry("4", "")).toBe("04/");
    expect(typeExpiry("04", "0")).toBe("04/");
    expect(typeExpiry("04/2", "04/")).toBe("04/2");
    expect(typeExpiry("04", "04/")).toBe("0");
  });

  it("runs out after its month", () => {
    expect(expired("11", "26", NOW)).toBe(false);
    expect(expired("10", "26", NOW)).toBe(true);
    expect(expired("01", "25", NOW)).toBe(true);
  });
});

describe("a site", () => {
  it("is cut to its host from a pasted address", () => {
    expect(hostOf("https://www.Amazon.com/ap/signin?x=1")).toBe("amazon.com");
    expect(hostOf("user@login.example.org:8443/x")).toBe("login.example.org");
    expect(hostOf("github.com")).toBe("github.com");
    expect(hostOf("localhost")).toBeUndefined();
    expect(hostOf("not a site")).toBeUndefined();
    expect(hostOf("")).toBeUndefined();
  });

  it("takes several, each once, and names the ones that aren't", () => {
    expect(sitesOf("amazon.com, https://amazon.com/x\nnope\namazon.de")).toEqual({ sites: ["amazon.com", "amazon.de"], bad: ["nope"] });
  });
});

describe("a variable", () => {
  it("has a name by the hub's rule, and none fleetd sets itself", () => {
    expect(envNameProblem("STRIPE_KEY")).toBeUndefined();
    expect(envNameProblem("")).toBeUndefined();
    expect(envNameProblem("1KEY")).toMatch(/Letters/u);
    expect(envNameProblem("A-B")).toMatch(/Letters/u);
    expect(envNameProblem("PATH")).toBe("fleetd sets PATH itself.");
    expect(envNameProblem("FLEETD_X")).toBe("fleetd sets FLEETD_X itself.");
    expect(envNameProblem("CLAUDE_CODE")).toMatch(/itself/u);
  });

  it("counts UTF-8 bytes without TextEncoder", () => {
    expect(utf8Bytes("abc")).toBe(3);
    expect(utf8Bytes("é")).toBe(2);
    expect(utf8Bytes("€")).toBe(3);
    expect(utf8Bytes("😀")).toBe(4);
  });

  it("reads a pasted .env", () => {
    const text = '# keys\nexport A=1\nB="two words"\n\nC=\'x\'\nbad line\nPATH=/x\nA=3\n';
    expect(parseDotenv(text)).toEqual({
      vars: [
        { name: "B", value: "two words" },
        { name: "C", value: "x" },
        { name: "A", value: "3" },
      ],
      bad: 2,
    });
  });
});

describe("a row's line", () => {
  it("says the one thing that tells items apart", () => {
    expect(rowLine(item({ kind: "login", meta: m({ sites: ["amazon.com"] }) }))).toBe("amazon.com");
    expect(rowLine(item({ kind: "login", meta: m({ sites: ["amazon.com", "amazon.de", "a.co"] }) }))).toBe("amazon.com +2");
    expect(rowLine(item({ kind: "login", meta: m({}) }))).toBe("No site");
    expect(rowLine(item({ kind: "card", meta: m({ brand: "visa", last4: "4242" }) }))).toBe("Visa ••4242");
    expect(rowLine(item({ kind: "card", meta: m({ brand: "other", last4: "1111" }) }))).toBe("Card ••1111");
    expect(rowLine(item({ kind: "address", meta: m({ country: "DE" }) }))).toMatch(/^(Germany|DE)$/u);
    expect(rowLine(item({ kind: "address", meta: m({}) }))).toBe("Address");
    expect(rowLine(item({ kind: "env", envName: "K", meta: m({ secret: true }) }))).toBe("Secret");
    expect(rowLine(item({ kind: "env", envName: "K", meta: m({ secret: false }) }))).toBe("Plain");
    expect(rowLine(item({ kind: "env", envName: "K", meta: m({ secret: false }), value: "eu-west-1" }))).toBe("eu-west-1");
  });
});

describe("who may show, change or delete an item", () => {
  it("is its creator or an admin, as the hub says; anyone else reads why", () => {
    expect(offWhy(item({ canReveal: true, canEdit: true }))).toEqual({ show: undefined, change: undefined });
    expect(offWhy(item({ canReveal: false, canEdit: false }))).toEqual({ show: NOT_SHOWN, change: NOT_CHANGED });
    expect(NOT_SHOWN).toBe("Only its creator or an admin can show it. Agents still fill it.");
    // A plain variable shows to everyone, but only its creator or an admin changes it.
    expect(offWhy(item({ kind: "env", canReveal: true, canEdit: false }))).toEqual({ show: undefined, change: NOT_CHANGED });
  });
});

describe("a row's title", () => {
  it("names a variable by its name, and a sink's by its label, never the hub's internal name", () => {
    expect(titleOf(item({ kind: "env", label: "STRIPE_KEY", envName: "STRIPE_KEY" }))).toBe("STRIPE_KEY");
    expect(titleOf(item({ kind: "env", label: "stripe.test_key", envName: "sink:env:stripe.test_key:/srv/app/.env" }))).toBe("stripe.test_key");
    expect(
      titleOf(item({ kind: "env", label: "DEPLOY_KEY", envName: "DEPLOY_KEY_1", meta: m({ sink: { kind: "file", machineId: "devbox", path: "/srv/key" } }) })),
    ).toBe("DEPLOY_KEY");
    expect(titleOf(item({ kind: "login", label: "Amazon" }))).toBe("Amazon");
  });

  it("is what search looks at, so the internal name never matches", () => {
    const sink = item({ itemId: "s", kind: "env", label: "stripe.test_key", envName: "sink:env:stripe.test_key:/srv/app/.env", meta: m({ secret: true }) });
    expect(sections([sink], "srv").length).toBe(0);
    expect(sections([sink], "stripe").map((s) => s.items.map((i) => i.itemId))).toEqual([["s"]]);
  });
});

describe("the list", () => {
  const items = [
    item({ itemId: "a", kind: "login", label: "Zed", meta: m({ sites: ["zed.dev"] }) }),
    item({ itemId: "b", kind: "login", label: "Amazon", meta: m({ sites: ["amazon.com"] }) }),
    item({ itemId: "c", kind: "card", label: "Visa (Personal)", meta: m({ brand: "visa", last4: "4242" }) }),
    item({ itemId: "d", kind: "env", label: "STRIPE_KEY", envName: "STRIPE_KEY", meta: m({ secret: true }) }),
    item({ itemId: "e", kind: "login", label: "Gone", deletedMs: 1 }),
  ];

  it("has a section per kind with items, sorted, without the trash", () => {
    expect(sections(items, "").map((s) => [s.header, s.items.map((i) => i.itemId)])).toEqual([
      ["Logins", ["b", "a"]],
      ["Cards", ["c"]],
      ["Variables", ["d"]],
    ]);
  });

  it("searches titles, lines and sites", () => {
    expect(sections(items, "4242").map((s) => s.items.map((i) => i.itemId))).toEqual([["c"]]);
    expect(sections(items, "AMAZON.COM").map((s) => s.items.map((i) => i.itemId))).toEqual([["b"]]);
    expect(sections(items, "stripe").map((s) => s.kind)).toEqual(["env"]);
    expect(sections(items, "nothing")).toEqual([]);
  });
});

describe("a form, checked", () => {
  it("takes a login's site from a pasted URL and names it by its host", () => {
    const r = check(draft("login", { sites: "https://www.amazon.com/ap" }, { username: " me@x.com ", password: " p w " }), false, NOW);
    expect(r).toEqual({ ok: true, value: { secret: { username: "me@x.com", password: " p w " }, label: "amazon.com", sites: ["amazon.com"] } });
  });

  it("refuses a login with no site or nothing to sign in with", () => {
    expect(check(draft("login", {}, { password: "x" }), false, NOW)).toEqual({ ok: false, problem: "Add the website it signs in to." });
    expect(check(draft("login", { sites: "x.com" }), false, NOW)).toEqual({ ok: false, problem: "Add a user name or a password." });
    expect(check(draft("login", { sites: "nope" }, { password: "x" }), false, NOW)).toEqual({ ok: false, problem: "nope isn't a website." });
  });

  it("refuses a verification code setup key that makes no codes, as the hub does", () => {
    const login = (totp: string) => check(draft("login", { sites: "shop.example" }, { password: "x", totp }), false, NOW);
    expect(login("3")).toEqual({ ok: false, problem: "That setup key is too short: a site's has at least 16 letters and digits." });
    expect(login("not a key at all!")).toMatchObject({ ok: false, problem: expect.stringContaining("letters A to Z and digits 2 to 7") });
    expect(login("jbsw y3dp ehpk 3pxp")).toMatchObject({ ok: true, value: { secret: { password: "x", totp: "jbswy3dpehpk3pxp" } } });
    expect(login("otpauth://totp/Shop:ada?secret=JBSWY3DPEHPK3PXP&issuer=Shop")).toMatchObject({ ok: true });
  });

  it("checks a card and splits its expiry", () => {
    const ok = check(draft("card", {}, { number: "4242 4242 4242 4242", expiry: "04/28", cvc: "123", name: "A Person" }), false, NOW);
    expect(ok).toEqual({ ok: true, value: { secret: { number: "4242424242424242", month: "04", year: "28", cvc: "123", name: "A Person" }, label: "Visa ••4242", sites: [] } });
    expect(check(draft("card", {}, { number: "4242 4242 4242 4241", expiry: "04/28", cvc: "123" }), false, NOW)).toMatchObject({ ok: false });
    expect(check(draft("card", {}, { number: "4242424242424242", expiry: "01/25", cvc: "123" }), false, NOW)).toEqual({ ok: false, problem: "That card has expired." });
    expect(check(draft("card", {}, { number: "378282246310005", expiry: "04/28", cvc: "123" }), false, NOW)).toMatchObject({ ok: false, problem: expect.stringMatching(/security code/u) });
  });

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

  it("needs an address's street, city and country, the country as its code", () => {
    expect(check(draft("address", {}, { line1: "Main St 1", city: "Berlin", country: "de" }), false, NOW)).toEqual({
      ok: true,
      value: { secret: { line1: "Main St 1", city: "Berlin", country: "DE" }, label: "Home", sites: [] },
    });
    expect(check(draft("address", {}, { line1: "x", city: "y", country: "Germany" }), false, NOW)).toMatchObject({ ok: false, problem: expect.stringMatching(/two-letter/u) });
    expect(check(draft("address", {}, { line1: "x" }), false, NOW)).toEqual({ ok: false, problem: "Add the street, city and country." });
  });

  it("checks a variable's name and keeps its value exactly", () => {
    expect(check(draft("env", { envName: "API_KEY", secret: false }, { value: " v " }), false, NOW)).toEqual({ ok: true, value: { secret: { value: " v " }, label: "API_KEY", sites: [], envName: "API_KEY", secretEnv: false } });
    expect(check(draft("env", { envName: "HOME" }, { value: "x" }), false, NOW)).toEqual({ ok: false, problem: "fleetd sets HOME itself." });
    expect(check(draft("env", { envName: "K" }), false, NOW)).toEqual({ ok: false, problem: "Give it a value." });
    expect(check(draft("env", { envName: "K" }, { value: "a\u0000b" }), false, NOW)).toMatchObject({ ok: false });
  });
});

describe("revealed fields", () => {
  it("show a card's number grouped and its expiry as MM/YY, and copy the number bare", () => {
    expect(shownFields("card", { number: "4242424242424242", month: "04", year: "28", cvc: "123" })).toEqual({ number: "4242 4242 4242 4242", expiry: "04/28", cvc: "123" });
    expect(copyText("number", "4242 4242 4242 4242")).toBe("4242424242424242");
    expect(copyText("password", " a b ")).toBe(" a b ");
  });

  it("are the ones the item has, when the hub says which", () => {
    expect(presentFields(item({ kind: "login", meta: m({ fields: ["username", "password"] }) })).map((f) => f.key)).toEqual(["username", "password"]);
    expect(presentFields(item({ kind: "card", meta: m({ brand: "visa" }) })).map((f) => f.key)).toEqual(["name", "number", "expiry", "cvc"]);
    expect(presentFields(item({ kind: "env", meta: m({}) })).map((f) => f.key)).toEqual(["value"]);
  });
});

describe("activity", () => {
  const name = (m: string, p: string) => (p === "p1" ? "Nova" : undefined);
  const entry: VaultAuditEntry = { n: 1, atMs: 0, itemId: "V1", action: "fill", outcome: "ok", data: {} };

  it("says what happened, where and for which bot, never a value", () => {
    expect(auditLine({ ...entry, action: "fill", machineId: "devbox", projectId: "p1", data: { site: "amazon.com", fields: ["password"] } }, name)).toEqual({ title: "Filled", detail: "amazon.com · Nova" });
    expect(auditLine({ ...entry, action: "reveal", data: {} }, name)).toEqual({ title: "Shown", detail: undefined });
    expect(auditLine({ ...entry, action: "fill_refused", outcome: "refused", data: { site: "amaz0n.com", message: "not one of its sites" } }, name)).toEqual({ title: "Fill refused", detail: "amaz0n.com · Not one of its sites" });
    expect(auditLine({ ...entry, action: "some_new_thing" }, name).title).toBe("Some new thing");
  });

  it("leaves one line once an import proposal is answered", () => {
    expect(importOutcome({ state: "open" })).toBeUndefined();
    expect(importOutcome({ state: "dismissed" })).toBe("Not imported");
    expect(importOutcome({ state: "imported", imported: 1 })).toBe("Imported 1 item into the vault");
    expect(importOutcome({ state: "imported", imported: 3 })).toBe("Imported 3 items into the vault");
  });

  it("shows the Vault only on a hub that has one", () => {
    const live = { phase: "live", hub: "http://devbox:4790", protocol: 1 } as const;
    expect(vaultShown({ ...live, features: ["vault"] })).toBe(true);
    expect(vaultShown({ ...live, features: [] })).toBe(false);
    expect(vaultShown({ phase: "connecting", hub: "http://devbox:4790", attempt: 1 })).toBe(false);
  });

  it("knows a hub with one team vault by its feature", () => {
    const live = { phase: "live", hub: "http://devbox:4790", protocol: 1 } as const;
    expect(teamVault({ ...live, features: ["vault", "vault_team"] })).toBe(true);
    expect(teamVault({ ...live, features: ["vault"] })).toBe(false);
  });
});

describe("where a set-aside variable may go", () => {
  it("lists every bot not archived, by title", () => {
    const p = (title: string, archivedAt?: string) => ({ title, ...(archivedAt === undefined ? {} : { archivedAt }) }) as never;
    expect(moveTargets({ "devbox/b": p("Nova"), "devbox/a": p("Atlas"), "devbox/c": p("Old", "2026-01-01T00:00:00Z") })).toEqual([
      { key: "devbox/a", title: "Atlas" },
      { key: "devbox/b", title: "Nova" },
    ]);
    expect(moveTargets(undefined)).toEqual([]);
  });
});

describe("Used by", () => {
  const shop = { machineId: "devbox", projectId: "shop" };
  const blog = { machineId: "devbox", projectId: "blog" };
  const env = (meta: Record<string, unknown> = {}, over: Partial<VaultItemSummary> = {}): VaultItemSummary =>
    item({ kind: "env", scope: "project", ...shop, label: "STRIPE_KEY", envName: "STRIPE_KEY", meta: m({ secret: true, ...meta } as never), ...over });

  it("reads the three choices and who they reach", () => {
    expect(usedByOf(env())).toBe("bot");
    expect(usedByOf(env({ usedBy: "all" }))).toBe("all");
    expect(usedByOf(env({ usedBy: [blog] }))).toEqual([blog]);
    expect(uses("all", blog)).toBe(true);
    expect(uses([blog], shop)).toBe(false);
  });

  it("a tap: this bot, all bots, or a bot ticked and unticked", () => {
    expect(usedByAfter("all", "bot")).toEqual([]);
    expect(usedByAfter("bot", "all")).toBe("all");
    expect(usedByAfter("bot", blog)).toEqual([blog]);
    expect(usedByAfter([blog], blog)).toEqual([]);
  });

  it("only a bot's own variable has one; another bot's on this bot's Vault is shared from it", () => {
    expect(shareable(env())).toBe(true);
    expect(shareable(env({}, { scope: "order", workstreamId: "W1" }))).toBe(false);
    expect(sharedFrom("devbox/shop", env())).toBeUndefined();
    expect(sharedFrom("devbox/blog", env())).toEqual(shop);
    expect(sharedFrom(undefined, env())).toBeUndefined();
  });

  it("words a share in the activity", () => {
    const row = (action: string, to: string[]): VaultAuditEntry => ({ n: 1, atMs: 0, itemId: "V1", action, outcome: "ok", data: { to } });
    const names = (_m: string, p: string) => ({ blog: "Blog" })[p];
    expect(auditLine(row("share", ["devbox/blog"]), names).title).toBe("Shared with Blog");
    expect(auditLine(row("unshare", ["*"]), names).title).toBe("No longer shared with all bots");
  });
});
