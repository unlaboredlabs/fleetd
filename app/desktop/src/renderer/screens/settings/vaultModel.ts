// The Vault in the person's words, with no UI, on the rules shared with the phone (shared/vaultRules.ts): each kind's
// fields and checks (a card's brand, its expiry as MM/YY, a variable's name by the hub's rule), the one quiet line a row
// shows ("Visa ••4242", "amazon.com", "Germany", "Secret"), which page lists an item, the filter and search, and an
// audit row in words. Values never come through here
// except as the person types them into a form; the lists hold metadata alone.
import type { ProjectRef, VaultAuditEntry, VaultItemSummary, VaultKind, VaultListInput } from "../../../shared/contracts";
import * as rules from "../../../shared/vaultRules";
import { ADDRESS_FIELDS, CARD_FIELDS, digits, expired, fieldsFor, groupNumber, isSecretEnv, listWords, luhn, reachOf, sameRef, shareable, sitesMeta, sitesOf, type Reach, type UsedBy } from "../../../shared/vaultRules";
import { byteLength, nameProblem } from "./projectModel";

export { givenTo, hasReach, importOutcome, isSecretEnv, reachLine, reachOf, reachSent, reachWords, REVEAL_MS, shareable, sitesMeta, usedByAfter, usedByOf } from "../../../shared/vaultRules";

/** The hub's app feature that serves the vault: an older hub shows no Vault rows rather than a page that fails. */
export const VAULT_FEATURE = "vault";
export const vaultServed = (features: readonly string[]): boolean => features.includes(VAULT_FEATURE);

/**
 * A hub with the team vault (D492): its "hub" items are the team's, and a "person" item is one set aside for its owner.
 * Without it (an older hub) the Vault page lists what vault_list gives as one list, and adds the same way: a new
 * login, card or address names no place, which that hub keeps as the person's own.
 */
export const TEAM_FEATURE = "vault_team";
export const teamServed = (features: readonly string[]): boolean => features.includes(TEAM_FEATURE);

/**
 * What the person adds and sees: the hub's kinds, and a token (an API key, a bearer token), which the hub keeps as a
 * login with no website and only a password. Nothing fills it on a site; an MCP server's header takes it.
 */
export type ItemKind = VaultKind | "token";

/** The order a list shows its kinds in. */
const ORDER: readonly ItemKind[] = ["login", "token", "card", "address", "env"];

/** Whether a login is a token: a password with no website, no user name and no authenticator secret. */
export const isToken = (item: Pick<VaultItemSummary, "kind" | "meta">): boolean => {
  if (item.kind !== "login" || sitesMeta(item).length > 0) return false;
  const fields = item.meta.fields;
  return Array.isArray(fields) && fields.includes("password") && !fields.includes("username") && !fields.includes("totp");
};

/** An item's kind as the person sees it: a token apart from the logins. */
export const kindOf = (item: Pick<VaultItemSummary, "kind" | "meta">): ItemKind => (isToken(item) ? "token" : item.kind);

/** A kind as a filter's word, a row in the + menu, and a form's title. */
export const KIND_WORDS: Readonly<Record<string, { plural: string; one: string }>> = {
  ...rules.KIND_WORDS,
  token: { plural: "Tokens", one: "Token" },
};

export const kindWords = (kind: ItemKind): { plural: string; one: string } => KIND_WORDS[kind] ?? { plural: "Items", one: "Item" };

/** The list's filter: every kind, or one. */
export type Filter = "all" | ItemKind;
/** The team's page filters its logins, tokens, cards and addresses; a project's holds only variables, so it has none. */
export const FILTERS: ReadonlyArray<{ value: Filter; label: string }> = [{ value: "all", label: "All" }, ...ORDER.filter((k) => k !== "env").map((k) => ({ value: k, label: kindWords(k).plural }))];

/** A Vault page: the team's logins, cards and addresses, or one project's variables (and its orders'). */
export type Whose = { readonly kind: "team" } | { readonly kind: "project"; readonly machineId: string; readonly projectId: string };

/** vault_list's input for a page: everything the person sees for the team's, the project's own for a project's. */
export const listInput = (whose: Whose, trash = false): VaultListInput => {
  const t = trash ? { trash: true } : {};
  return whose.kind === "project" ? { machineId: whose.machineId, projectId: whose.projectId, ...t } : t;
};

/**
 * An item set aside for this person: one of their own from before the team vault, never shared, on a hub with several
 * people, which the hub keeps as "person". Only they list it, nothing fills or gets it, and they move it to the team
 * vault (or a variable to a project, vault_move) or delete it.
 */
export const isSetAside = (item: Pick<VaultItemSummary, "scope">, team: boolean): boolean => team && item.scope === "person";

/** A project's variable or one of its orders'. */
const projectEnv = (item: Pick<VaultItemSummary, "kind" | "scope">): boolean => item.kind === "env" && (item.scope === "project" || item.scope === "order");

/**
 * Whether a listed item belongs on the page: a project's shows its variables and its orders'; the team's every other
 * item. On a hub from before the team vault that is every login, card and address the person sees, and their own
 * variables, so nothing they had goes missing. Items set aside have their own section (SetAsidePart).
 */
export const onPage = (whose: Whose, item: Pick<VaultItemSummary, "kind" | "scope">, team: boolean): boolean =>
  !isSetAside(item, team) && (whose.kind === "project" ? projectEnv(item) : !projectEnv(item));

/**
 * Where a page's new item goes, as vault_save and vault_import take it. A login, card or address names no place: a hub
 * with the team vault keeps it there, and one from before keeps it as the person's own, as its You › Vault did. A
 * variable is the project's.
 */
export const placeOf = (whose: Whose): { scope?: "project"; machineId?: string; projectId?: string } =>
  whose.kind === "project" ? { scope: "project", machineId: whose.machineId, projectId: whose.projectId } : {};

/** The kinds a page adds: the team's logins, tokens, cards and addresses; a project's variables. */
export const pageKinds = (whose: Whose): ItemKind[] => (whose.kind === "project" ? ["env"] : ["login", "token", "card", "address"]);

// ——— Cards ———

/** The hub's brand words (vault fields.ts BRAND_NAMES). */
const BRAND_NAMES: Readonly<Record<string, string>> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "Amex",
  discover: "Discover",
  diners: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
};

/** The card's brand from its first digits, as the hub tells it; undefined while it can't tell. */
export const brandOf = (number: string): string | undefined => {
  const n = digits(number);
  if (n.startsWith("4")) return "visa";
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/u.test(n)) return "mastercard";
  if (/^3[47]/u.test(n)) return "amex";
  if (/^(6011|65|64[4-9])/u.test(n)) return "discover";
  if (/^35(2[89]|[3-8])/u.test(n)) return "jcb";
  if (/^3(0[0-5]|[68])/u.test(n)) return "diners";
  if (n.startsWith("62")) return "unionpay";
  return undefined;
};

export const brandName = (brand: string | undefined): string => (brand === undefined ? "Card" : (BRAND_NAMES[brand] ?? "Card"));

/** "0428", "04/28", "4/2028" as month and four-digit year; undefined while it isn't one. */
export const parseExpiry = (text: string): { month: string; year: string } | undefined => {
  const t = text.trim();
  const m = /^(\d{1,2})\s*[/\-. ]?\s*(\d{2}|\d{4})$/u.exec(/^\d{4}$/u.test(t) ? `${t.slice(0, 2)}/${t.slice(2)}` : t);
  if (m === null) return undefined;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return undefined;
  const year = m[2] ?? "";
  return { month: String(month).padStart(2, "0"), year: year.length === 2 ? `20${year}` : year };
};

export const cvcOk = (cvc: string, brand: string | undefined): boolean => (brand === "amex" ? /^[0-9]{4}$/u : /^[0-9]{3,4}$/u).test(cvc);

// ——— Rows ———

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** A region's name for a two-letter country code, or the code when Intl can't name it. */
export const countryName = (code: string): string => {
  if (!/^[A-Za-z]{2}$/u.test(code)) return code;
  try {
    return new Intl.DisplayNames(undefined, { type: "region" }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
};

/** The one quiet line under a row's title, from its readable metadata alone. */
export const rowLine = (item: Pick<VaultItemSummary, "kind" | "meta" | "value">): string => {
  if (isToken(item)) return "Token";
  switch (item.kind) {
    case "login": {
      const sites = sitesMeta(item);
      return sites.length === 0 ? "No site" : sites.length === 1 ? (sites[0] ?? "") : `${sites[0] ?? ""} +${String(sites.length - 1)}`;
    }
    case "card": {
      const last4 = str(item.meta.last4);
      return [brandName(str(item.meta.brand)), last4 === undefined ? undefined : `••${last4}`].filter((x) => x !== undefined).join(" ");
    }
    case "address": {
      const country = str(item.meta.country);
      return country === undefined ? "Address" : countryName(country);
    }
    case "env":
      return isSecretEnv(item) ? "Secret" : (item.value ?? "");
    default:
      return "";
  }
};

/**
 * The names the vault's words need, each undefined where this app doesn't know it (a bot that was removed, an order
 * that closed, an agent that ended long ago). An id never stands in for a name: the words go on without one.
 */
export interface VaultNames {
  readonly project: (machineId: string, projectId: string) => string | undefined;
  readonly order: (workstreamId: string) => string | undefined;
  readonly agent: (taskId: string) => string | undefined;
}

/** A bot this app can't name. */
export const SOME_BOT = "another bot";

/**
 * An order's variable on its project's page: its order by title, beside the name (`tag`) and in the item's own line
 * (`line`); "one order" where the title isn't known.
 */
export const orderTag = (item: Pick<VaultItemSummary, "scope" | "workstreamId">, order: VaultNames["order"]): { tag: string; line: string } | undefined => {
  if (item.scope !== "order") return undefined;
  const title = item.workstreamId === undefined ? undefined : order(item.workstreamId);
  return title === undefined ? { tag: "One order", line: "For one order" } : { tag: title, line: `For the order ${title}` };
};

/**
 * The title a row shows: a variable by its name, everything else by its label. A `request_secret` sink's variable is
 * named in the hub's own namespace (`sink:<kind>:<key>:<path>`), never shown: its label says it.
 */
export const titleOf = (item: Pick<VaultItemSummary, "kind" | "label" | "envName" | "meta">): string =>
  item.kind === "env" && item.meta.sink === undefined ? (item.envName ?? item.label) : item.label;

/** Whether an item matches what was typed in the search field: its title, its line, its sites. */
export const matches = (item: VaultItemSummary, query: string): boolean => {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return `${titleOf(item)} ${rowLine(item)} ${sitesMeta(item).join(" ")}`.toLowerCase().includes(q);
};

/** The rows a page lists: those of the filter's kind matching the search, by kind, then by title. */
export const shownItems = (items: readonly VaultItemSummary[], filter: Filter, query: string): VaultItemSummary[] =>
  items
    .filter((i) => (filter === "all" || kindOf(i) === filter) && matches(i, query))
    .slice()
    .sort((a, b) => ORDER.indexOf(kindOf(a)) - ORDER.indexOf(kindOf(b)) || titleOf(a).localeCompare(titleOf(b)));

// ——— Forms ———

/** Each kind's fields, in the order the item panel shows them, with their words and how they're shown. */
export interface FieldSpec {
  readonly key: string;
  readonly label: string;
  /** Shown as dots until revealed; the rest of a card's or address's fields are sealed too, but show once revealed. */
  readonly masked: boolean;
  /** Typed in a field of several lines. */
  readonly multiline?: boolean;
}

export const FIELDS: Readonly<Record<string, readonly FieldSpec[]>> = {
  login: [
    { key: "username", label: "User name", masked: false },
    { key: "password", label: "Password", masked: true },
    { key: "totp", label: "Authenticator secret", masked: true },
    { key: "notes", label: "Notes", masked: true, multiline: true },
  ],
  card: CARD_FIELDS,
  address: [{ key: "name", label: "Full name", masked: false }, ...ADDRESS_FIELDS],
  env: [{ key: "value", label: "Value", masked: true, multiline: true }],
  token: [{ key: "password", label: "Token", masked: true }],
};

export const fieldsOf = (kind: ItemKind): readonly FieldSpec[] => FIELDS[kind] ?? [];

/** The fields the hub keeps sealed for a kind: a card's expiry is its month and year. */
export const sealedFields = (kind: ItemKind): string[] => (kind === "card" ? ["name", "number", "month", "year", "cvc"] : fieldsOf(kind).map((f) => f.key));

/** Which fields the item has, from its metadata (`fields`), when the hub says; else all of its kind's. */
export const presentFields = (item: Pick<VaultItemSummary, "kind" | "meta">): FieldSpec[] => {
  const listed = item.meta.fields;
  if (!Array.isArray(listed)) return [...fieldsOf(kindOf(item))];
  return fieldsOf(kindOf(item)).filter((f) => fieldsFor(item.kind, f.key).some((k) => (listed as readonly string[]).includes(k)));
};

/** A revealed card's fields as the panel shows them: the number grouped, the expiry as MM/YY. */
export const shownFields = (kind: VaultKind, revealed: Readonly<Record<string, string>>): Record<string, string> => {
  if (kind !== "card") return { ...revealed };
  const { month, year, number, ...rest } = revealed;
  return {
    ...rest,
    ...(number === undefined ? {} : { number: groupNumber(number) }),
    ...(month === undefined || year === undefined ? {} : { expiry: `${month}/${year.slice(-2)}` }),
  };
};

/** A form as the person left it: every field as typed, plus the label, sites and (a variable's) name and secrecy. */
export interface Draft {
  readonly kind: ItemKind;
  readonly label: string;
  readonly sites: string;
  readonly envName: string;
  readonly secret: boolean;
  /** A bot's secret variable: who gets it (Given to). */
  readonly reach: Reach;
  readonly fields: Readonly<Record<string, string>>;
  /** Sealed fields an edit clears: sent as "", which the hub drops, apart from a field left empty, which stays. */
  readonly cleared: readonly string[];
  /** An edited variable was plain: its form holds its value, so an emptied one is a value. A secret's form doesn't. */
  readonly plainBefore: boolean;
}

export const emptyDraft = (kind: ItemKind): Draft => ({ kind, label: "", sites: "", envName: "", secret: true, reach: "all", fields: {}, cleared: [], plainBefore: false });

const CLEARABLE: Readonly<Record<string, readonly string[]>> = rules.CLEARABLE;
/** Whether an edit may clear the field: a token's never, as it is all a token has. */
export const clearable = (kind: ItemKind, key: string): boolean => (CLEARABLE[kind] ?? []).includes(key);

/** An item's form to edit: its label, sites and name as they are; its sealed fields empty, as they stay unless typed. */
export const draftOf = (item: VaultItemSummary): Draft => ({
  kind: kindOf(item),
  label: item.label,
  sites: sitesMeta(item).join("\n"),
  envName: item.kind === "env" ? titleOf(item) : "",
  secret: isSecretEnv(item),
  reach: reachOf(item),
  fields: item.kind === "env" && !isSecretEnv(item) && item.value !== undefined ? { value: item.value } : {},
  cleared: [],
  plainBefore: item.kind === "env" && !isSecretEnv(item),
});

export interface Checked {
  /** What goes to the hub sealed: only the fields typed (an edit merges them into the stored ones). */
  readonly fields: Record<string, string>;
  readonly label: string;
  readonly sites: readonly string[];
  readonly envName?: string;
  readonly secret?: boolean;
}

export type CheckResult = { readonly ok: true; readonly value: Checked } | { readonly ok: false; readonly problem: string };

/**
 * The draft checked: what to send, or the first problem in the person's words. `editing`: an item that has its fields
 * already, so a field left empty stays as it is rather than being required.
 */
export const check = (d: Draft, editing: boolean, now: Date): CheckResult => {
  const f = (k: string) => (d.fields[k] ?? "").trim();
  const fields: Record<string, string> = {};
  const put = (k: string, v: string) => {
    if (v !== "") fields[k] = v;
  };
  let label = d.label.trim();
  const { sites, bad } = sitesOf(d.sites);
  switch (d.kind) {
    case "login": {
      if (bad[0] !== undefined) return { ok: false, problem: `${bad[0]} isn't a website.` };
      if (!editing && sites.length === 0) return { ok: false, problem: "Add the website it signs in to." };
      if (!editing && f("password") === "" && f("username") === "") return { ok: false, problem: "Add a user name or a password." };
      put("username", f("username"));
      // A password is kept exactly as typed: spaces may be part of it.
      const password = d.fields["password"] ?? "";
      if (password !== "") fields["password"] = password;
      put("totp", f("totp").replace(/\s/gu, ""));
      put("notes", f("notes"));
      if (label === "") label = sites[0] ?? "";
      break;
    }
    case "token": {
      // Only a name and the token: no website, so nothing fills it on a site. Pasted with a line break, it loses it.
      const token = (d.fields["password"] ?? "").trim();
      if (!editing && token === "") return { ok: false, problem: "Paste the token." };
      if (/[\r\n]/u.test(token)) return { ok: false, problem: "A token is one line." };
      if (token !== "") fields["password"] = token;
      return label === "" ? { ok: false, problem: "Give it a name." } : label.length > VAULT_LABEL_MAX ? { ok: false, problem: `A name is up to ${String(VAULT_LABEL_MAX)} characters.` } : { ok: true, value: { fields, label, sites: [] } };
    }
    case "card": {
      const number = digits(f("number"));
      if (number !== "" || !editing) {
        if (!luhn(number)) return { ok: false, problem: "That card number doesn't look right." };
        fields["number"] = number;
      }
      const exp = f("expiry");
      if (exp !== "" || !editing) {
        const e = parseExpiry(exp);
        if (e === undefined) return { ok: false, problem: "Type the expiry as MM/YY." };
        if (expired(e.month, e.year, now)) return { ok: false, problem: "That card has expired." };
        fields["month"] = e.month;
        fields["year"] = e.year;
      }
      const cvc = f("cvc");
      if (cvc !== "" || !editing) {
        if (!cvcOk(cvc, number === "" ? undefined : brandOf(number))) return { ok: false, problem: "The security code is the 3 or 4 digits on the card." };
        fields["cvc"] = cvc;
      }
      put("name", f("name"));
      if (label === "" && !editing) label = `${brandName(brandOf(number))} ••${number.slice(-4)}`;
      break;
    }
    case "address": {
      for (const k of sealedFields("address")) if (k !== "country") put(k, f(k));
      if (f("country") !== "") {
        if (!/^[A-Za-z]{2}$/u.test(f("country"))) return { ok: false, problem: "Type the country as its two-letter code, like DE or US." };
        fields["country"] = f("country").toUpperCase();
      }
      if (!editing && (f("line1") === "" || f("city") === "" || f("country") === "")) return { ok: false, problem: "Add the street, city and country." };
      if (bad[0] !== undefined) return { ok: false, problem: `${bad[0]} isn't a website.` };
      if (label === "" && !editing) label = "Home";
      break;
    }
    case "env": {
      const name = d.envName.trim();
      if (!editing) {
        const why = nameProblem(name);
        if (why !== null) return { ok: false, problem: why };
        if (name.length > VAULT_LABEL_MAX) return { ok: false, problem: `A variable's name is up to ${String(VAULT_LABEL_MAX)} characters here.` };
      }
      // A value is kept exactly as typed, but the empty one means "unchanged" on an edit of a secret.
      const value = d.fields["value"] ?? "";
      if (!editing && d.secret && value === "") return { ok: false, problem: "Type or paste the value." };
      if (byteLength(value) > 64 * 1024) return { ok: false, problem: "A value is at most 64 KiB." };
      if (value.includes("\u0000")) return { ok: false, problem: "A value can't hold a NUL character." };
      // A value typed is sent. Empty: a new plain variable's, or an emptied plain one's, is its value. An edited secret's
      // form never held its value, so empty there keeps it, even when the edit makes it plain: "" would clear it.
      if (value !== "" || (!d.secret && (!editing || d.plainBefore))) fields["value"] = value;
      return { ok: true, value: { fields, label: name || label, sites: [], ...(editing ? {} : { envName: name }), secret: d.secret } };
    }
  }
  if (label === "") return { ok: false, problem: "Give it a name." };
  if (label.length > VAULT_LABEL_MAX) return { ok: false, problem: `A name is up to ${String(VAULT_LABEL_MAX)} characters.` };
  // Cleared on an edit: "" tells the hub to drop the field, where a field left out stays as it is.
  if (editing) for (const k of d.cleared) if (clearable(d.kind, k)) fields[k] = "";
  return { ok: true, value: { fields, label, sites } };
};

/** The hub's longest label (vault fields.ts LABEL_MAX). */
export const VAULT_LABEL_MAX = 120;

// ——— Activity ———

const DONE_WORDS: Readonly<Record<string, string>> = { ...rules.ACTION_WORDS, adopt: "Moved into the vault" };

/** What was tried, for a row whose outcome says it was refused or failed: "Fill" beside "refused", not "Filled". */
const TRIED_WORDS: Readonly<Record<string, string>> = {
  fill: "Fill",
  inject: "Give to an agent",
  deliver: "Send to a machine",
  reveal: "Show",
  create: "Add",
  update: "Change",
  delete: "Delete",
  restore: "Restore",
  share: "Share",
  unshare: "Stop sharing",
  import: "Import from 1Password",
  purchase: "Pay",
  rotate: "Rotate the key",
  unlock: "Unlock the vault",
  adopt: "Move into the vault",
};

/** Who did it, from the hub's `by`: a person's device by its name. An agent's session or a key's id is no name. */
const byWords = (by: string | undefined): string | undefined => (by?.startsWith("human:") === true ? by.slice("human:".length) || undefined : undefined);

const sentence = (s: string): string => (s === "" ? s : `${s.charAt(0).toUpperCase()}${s.slice(1)}`);

/**
 * One audit row in words: what happened, then where and by whom. Never a value, and never an id. A row that was
 * refused or failed says so once, in `outcome`, which the row shows as its own coloured word: the title is then what
 * was tried ("Fill", beside "refused").
 */
export const auditLine = (e: VaultAuditEntry, names: VaultNames): { title: string; outcome: "refused" | "failed" | undefined; detail: string | undefined } => {
  const data = e.data;
  // The hub names a refused fill by its own action (`fill_refused`) and gives it the outcome too: one word for both.
  const named = /^(.+)_(refused|failed)$/u.exec(e.action);
  const action = named?.[1] ?? e.action;
  const outcome = e.outcome === "refused" || e.outcome === "failed" ? e.outcome : (named?.[2] as "refused" | "failed" | undefined);
  const plain = sentence(action.replace(/_/gu, " "));
  const base = outcome === undefined ? (DONE_WORDS[action] ?? plain) : (TRIED_WORDS[action] ?? plain);
  const to = (e.action === "share" || e.action === "unshare") && data.to !== undefined ? targetsWords(data.to, names.project) : undefined;
  const what = to === undefined ? base : `${base} with ${to}`;
  const title = e.outcome === "pending" ? `${what}…` : what;
  const project = e.machineId === undefined || e.projectId === undefined ? undefined : names.project(e.machineId, e.projectId);
  const who = e.taskId === undefined ? byWords(str(data.by)) : (names.agent(e.taskId) ?? "An agent");
  const field = data.fields?.length === 1 ? data.fields[0] : undefined;
  const why = outcome === undefined ? undefined : str(data.message);
  const parts = [str(data.site), field, project, who, why];
  const detail = parts.filter((x) => x !== undefined && x !== "").join(" · ");
  return { title, outcome, detail: detail === "" ? undefined : detail };
};

/** The hub's reasons a vault call failed, in the person's words; undefined for any other. */
export const vaultErrorWords = (e: { readonly reason?: string | undefined }): string | undefined => {
  if (e.reason === "vault_locked") return "The vault is locked. Unlock it under Settings › Vault.";
  if (e.reason === "vault_rate_limited") return "Too many items were shown in the last hour. Try again later.";
  if (e.reason === "vault_key_missing") return "The vault's key is missing on the workspace. An owner restores it with the recovery code (fleetd vault restore-key).";
  return undefined;
};

/**
 * What the Secret switch says it means. A value is shown again only after the computer's own check (main/vault.ts
 * proveHere): Touch ID or the Mac's password on a Mac (`mac`), a confirmation elsewhere, and never in a browser.
 */
export const secretLine = (secret: boolean, web: boolean, mac: boolean): string =>
  !secret
    ? "Shown as it is, in lists too."
    : web
      ? "Masked in every list and log. Showing it again needs the fleetd desktop or phone app."
      : mac
        ? "Masked in every list and log. You can show it again with Touch ID or your Mac's password."
        : "Masked in every list and log. You can show it again after you confirm it.";

// ——— The trash, a pasted .env ———

/** How long a deleted item stays in the trash. */
export const TRASH_MS = 30 * 86_400_000;

/** Until when an item in the trash stays, counted in days: a day or a time can't read wrong beside "on". */
export const goneLine = (deletedMs: number, nowMs: number): string => {
  const left = deletedMs + TRASH_MS - nowMs;
  if (left <= 0) return "Its 30 days are over: it's gone for good at the next cleanup.";
  const days = Math.ceil(left / 86_400_000);
  return days === 1 ? "Gone for good within a day." : `Gone for good in ${String(days)} days.`;
};

/**
 * The bot's own variable of `name`, which a pasted `.env` updates in place: never an order's, never a file sink,
 * never in the trash, and never another bot's variable shared with this one.
 */
export const ownEnvItem = (whose: Whose, items: readonly VaultItemSummary[], name: string): VaultItemSummary | undefined =>
  whose.kind === "project" ? items.find((i) => shareable(i) && sharedFrom(whose, i) === undefined && i.envName === name) : undefined;

/**
 * A pasted .env where some variables didn't go through, each saved on its own: which failed and why (those with the
 * same reason together), and how many were saved.
 */
export const pasteFailed = (failed: ReadonlyArray<{ readonly name: string; readonly why: string }>, saved: number): string => {
  const whys = new Map<string, string[]>();
  for (const { name, why } of failed) {
    const names = whys.get(why);
    if (names === undefined) whys.set(why, [name]);
    else names.push(name);
  }
  const lines = [...whys.entries()].map(([why, names]) => `${names.join(", ")}: ${why}`);
  if (saved > 0) lines.push(`Saved ${String(saved)} ${saved === 1 ? "variable" : "variables"}.`);
  return lines.join("\n");
};

// ——— Used by: which bots get a bot's variable (vault_share, D492's variables shared within the workspace) ———

/** Used by in words: "This bot", "All bots", or the bots' names. */
export const usedByWords = (u: UsedBy, name: (r: ProjectRef) => string): string =>
  u === "bot" ? "This bot" : u === "all" ? "All bots" : listWords(u.map(name));

/** On a bot's Vault page, a variable another bot shares with it: that bot. */
export const sharedFrom = (whose: Whose, item: Pick<VaultItemSummary, "machineId" | "projectId" | "scope">): ProjectRef | undefined =>
  whose.kind === "project" && item.scope === "project" && item.machineId !== undefined && item.projectId !== undefined && !sameRef(item as ProjectRef, whose)
    ? { machineId: item.machineId, projectId: item.projectId }
    : undefined;

/** An audit row's `to` in words: the bots by name, or all bots for `*`. */
export const targetsWords = (to: readonly string[], projectName: (machineId: string, projectId: string) => string | undefined): string =>
  to.includes("*")
    ? "all bots"
    : listWords(
        to.map((t) => {
          const [m = "", p = ""] = t.split("/");
          return projectName(m, p) ?? SOME_BOT;
        }),
      );
