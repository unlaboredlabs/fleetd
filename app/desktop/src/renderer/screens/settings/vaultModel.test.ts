import { describe, expect, it } from "vitest";
import type { VaultAuditEntry, VaultItemSummary } from "../../../shared/contracts";
import { auditLine, check, draftOf, emptyDraft, givenTo, goneLine, hasReach, orderTag, ownEnvItem, pasteFailed, reachOf, reachSent, reachWords, secretLine, targetsWords, type VaultNames } from "./vaultModel";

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

// Made-up ids, as the hub gives them: none belongs in a line a person reads.
const TASK = "T4242";
const ORDER = "W77";
const names: VaultNames = {
  project: (m, p) => (m === "devbox" && p === "shop" ? "Shop" : undefined),
  order: (w) => (w === ORDER ? "Checkout tests" : undefined),
  agent: (t) => (t === TASK ? "Fix the cart total" : undefined),
};
const nobody: VaultNames = { project: () => undefined, order: () => undefined, agent: () => undefined };
const entry = (over: Partial<VaultAuditEntry>): VaultAuditEntry => ({ n: 1, atMs: 0, action: "fill", outcome: "ok", data: {}, ...over });

describe("an activity row", () => {
  it("says a refused or failed outcome once, as its own word, and the title is what was tried", () => {
    for (const outcome of ["refused", "failed"] as const) {
      for (const action of ["fill", "reveal", "fill_refused", "reveal_refused", "purchase", "deliver"] as const) {
        const line = auditLine(entry({ action, outcome }), names);
        expect(line.outcome).toBe(outcome);
        expect(`${line.title} ${line.outcome ?? ""}`).not.toMatch(/refused.*refused|failed.*failed|refused.*failed|failed.*refused/iu);
      }
    }
    expect(auditLine(entry({ outcome: "refused", data: { site: "amazon.com", message: "amazon.com isn't one of its sites" } }), names)).toEqual({
      title: "Fill",
      outcome: "refused",
      detail: "amazon.com · amazon.com isn't one of its sites",
    });
    expect(auditLine(entry({ data: { site: "amazon.com", fields: ["password"] } }), names)).toEqual({ title: "Filled", outcome: undefined, detail: "amazon.com · password" });
  });

  it("names the agent, the bot and the person's device, and never shows an id", () => {
    const by = auditLine(entry({ taskId: TASK, machineId: "devbox", projectId: "shop", data: { site: "amazon.com", by: `task:${TASK}` } }), names);
    expect(by.detail).toBe("amazon.com · Shop · Fix the cart total");
    // An agent, a bot or a key this app has no name for: plain words, not its id.
    const rows = [
      entry({ taskId: TASK, machineId: "devbox", projectId: "p-9f3a", data: { by: `task:${TASK}` } }),
      entry({ action: "reveal", data: { by: "key:K9f3a11" } }),
      entry({ action: "reveal", data: { by: "P0000000000000000000000000000000001" } }),
      entry({ action: "share", data: { to: ["devbox/p-9f3a"], by: "human:Sam's laptop" } }),
    ].map((e) => auditLine(e, nobody));
    expect(rows.map((r) => [r.title, r.detail])).toEqual([
      ["Filled", "An agent"],
      ["Shown", undefined],
      ["Shown", undefined],
      ["Shared with another bot", "Sam's laptop"],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/T4242|K9f3a11|P0000|p-9f3a/u);
  });
});

describe("the vault's words", () => {
  it("tags an order's variable with the order's title, never its id", () => {
    const v = { scope: "order", workstreamId: ORDER } as Pick<VaultItemSummary, "scope" | "workstreamId">;
    expect(orderTag(v, names.order)).toEqual({ tag: "Checkout tests", line: "For the order Checkout tests" });
    expect(orderTag(v, nobody.order)).toEqual({ tag: "One order", line: "For one order" });
    expect(orderTag({ scope: "project" }, names.order)).toBeUndefined();
    expect(targetsWords(["devbox/shop", "devbox/p-9f3a"], names.project)).toBe("Shop and another bot");
  });

  it("names Touch ID only on a Mac", () => {
    expect(secretLine(true, false, true)).toBe("Masked in every list and log. You can show it again with Touch ID or your Mac's password.");
    expect(secretLine(true, false, false)).toBe("Masked in every list and log. You can show it again after you confirm it.");
    expect(secretLine(true, true, false)).toBe("Masked in every list and log. Showing it again needs the fleetd desktop or phone app.");
    expect(secretLine(true, false, false) + secretLine(true, true, false) + secretLine(false, false, false)).not.toContain("Touch ID");
  });

  it("counts an item's time left in the trash in days", () => {
    const DAY = 86_400_000;
    const deleted = Date.parse("2026-11-09T12:00:00Z");
    expect(goneLine(deleted, deleted)).toBe("Gone for good in 30 days.");
    expect(goneLine(deleted, deleted + 28 * DAY + 1)).toBe("Gone for good in 2 days.");
    // The last day, and a day past it: no "on today" or "on yesterday".
    expect(goneLine(deleted, deleted + 29 * DAY + 1)).toBe("Gone for good within a day.");
    expect(goneLine(deleted, deleted + 31 * DAY)).toBe("Its 30 days are over: it's gone for good at the next cleanup.");
  });

  it("groups pasted variables that failed by reason, and counts how many were saved", () => {
    expect(
      pasteFailed(
        [
          { name: "TWO", why: "The workspace didn't answer." },
          { name: "FOUR", why: "The workspace didn't answer." },
        ],
        2,
      ),
    ).toBe("TWO, FOUR: The workspace didn't answer.\nSaved 2 variables.");
    expect(
      pasteFailed(
        [
          { name: "A", why: "You can't change A." },
          { name: "B", why: "The vault is locked." },
        ],
        1,
      ),
    ).toBe("A: You can't change A.\nB: The vault is locked.\nSaved 1 variable.");
    expect(pasteFailed([{ name: "A", why: "The vault is locked." }], 0)).toBe("A: The vault is locked.");
  });

  it("matches only the bot's own project variable for a pasted name", () => {
    const whose = { kind: "project" as const, machineId: "devbox", projectId: "shop" };
    const own = item({ itemId: "V1", kind: "env", scope: "project", machineId: "devbox", projectId: "shop", label: "K", envName: "K", meta: { source: { kind: "typed" }, secret: true } });
    const shared = item({ itemId: "V2", kind: "env", scope: "project", machineId: "devbox", projectId: "other", label: "S", envName: "S", meta: { source: { kind: "typed" }, secret: true } });
    const order = item({ itemId: "V3", kind: "env", scope: "order", machineId: "devbox", projectId: "shop", workstreamId: "W7", label: "O", envName: "O", meta: { source: { kind: "typed" }, secret: true } });
    const sink = item({ itemId: "V4", kind: "env", scope: "project", machineId: "devbox", projectId: "shop", label: "F", envName: "F", meta: { source: { kind: "typed" }, secret: true, sink: { kind: "env", machineId: "devbox", path: "/srv/.env" } } });
    const deleted = item({ itemId: "V5", kind: "env", scope: "project", machineId: "devbox", projectId: "shop", label: "D", envName: "D", deletedMs: 1, meta: { source: { kind: "typed" }, secret: true } });
    const all = [own, shared, order, sink, deleted];
    expect(ownEnvItem(whose, all, "K")?.itemId).toBe("V1");
    expect(ownEnvItem(whose, all, "S")).toBeUndefined();
    expect(ownEnvItem(whose, all, "O")).toBeUndefined();
    expect(ownEnvItem(whose, all, "F")).toBeUndefined();
    expect(ownEnvItem(whose, all, "D")).toBeUndefined();
    expect(ownEnvItem({ kind: "team" }, all, "K")).toBeUndefined();
  });
});
