// The phone's Vault in the person's words, with no UI: each kind's fields and checks (a card's number by Luhn and its
// brand, its expiry as MM/YY, a login's site cut from a pasted address, a variable's name by the hub's rule), the one
// quiet line a row shows ("Visa ••4242", "amazon.com", "Germany", "Secret"), why a control is off, and the list's
// sections and search. Values never come through here except as the person types them into a form; the lists
// hold metadata alone.
import { isArchived, type HubState, type ProjectSummary } from "../../desktop";
import { totpKeyProblem } from "./totp";
import type { VaultAuditEntry, VaultImportCard, VaultItemSummary, VaultKind } from "./types";

/** Whether the hub has a vault: an older one shows no Vault rows rather than a screen that fails. */
export const vaultShown = (hub: HubState): boolean => hub.phase === "live" && hub.features?.includes("vault") === true;

/**
 * Whether the hub keeps one team vault (logins, cards and addresses) with variables per project, and so sets aside a
 * person's own items from before. An older hub still lists them as the person's own.
 */
export const teamVault = (hub: HubState): boolean => hub.phase === "live" && hub.features?.includes("vault_team") === true;

export const KINDS: readonly VaultKind[] = ["login", "card", "address", "env"];

/** What the team vault holds; a project's Vault holds variables. */
export const TEAM_KINDS: readonly VaultKind[] = ["login", "card", "address"];

/** Whether a kind from the hub is one this app knows. */
export const knownKind = (kind: string): kind is VaultKind => (KINDS as readonly string[]).includes(kind);

/** A kind as a section's header, a row in the + menu, and a screen's title. */
export const KIND_WORDS: Readonly<Record<VaultKind, { plural: string; one: string }>> = {
  login: { plural: "Logins", one: "Login" },
  card: { plural: "Cards", one: "Card" },
  address: { plural: "Addresses", one: "Address" },
  env: { plural: "Variables", one: "Variable" },
};

// ——— Cards ———

/** The digits of what was typed or pasted: spaces, dashes and dots dropped. */
export const digits = (text: string): string => text.replace(/[^0-9]/gu, "");

/** The Luhn check every card number passes. */
export const luhn = (number: string): boolean => {
  if (!/^[0-9]{12,19}$/u.test(number)) return false;
  let sum = 0;
  for (let i = 0; i < number.length; i++) {
    let d = number.charCodeAt(number.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

export type Brand = "Visa" | "Mastercard" | "Amex" | "Discover" | "Diners" | "JCB" | "UnionPay" | "Maestro";

/** The card's brand from its first digits, as far as they go; undefined while it can't tell. */
export const brandOf = (number: string): Brand | undefined => {
  const n = digits(number);
  const head = (k: number) => Number(n.slice(0, k));
  if (n.startsWith("4")) return "Visa";
  if (/^3[47]/u.test(n)) return "Amex";
  if ((head(2) >= 51 && head(2) <= 55) || (n.length >= 4 && head(4) >= 2221 && head(4) <= 2720)) return "Mastercard";
  if (/^(6011|65|64[4-9])/u.test(n)) return "Discover";
  if (/^(36|38|30[0-5])/u.test(n)) return "Diners";
  if (/^35(2[89]|[3-8])/u.test(n)) return "JCB";
  if (n.startsWith("62")) return "UnionPay";
  if (/^(5[06-9]|6[0-9])/u.test(n)) return "Maestro";
  return undefined;
};

/** The number in groups as it's printed on the card: 4-6-5 for Amex, fours for the rest. */
export const groupNumber = (number: string): string => {
  const n = digits(number).slice(0, 19);
  const sizes = brandOf(n) === "Amex" ? [4, 6, 5] : [4, 4, 4, 4, 3];
  const out: string[] = [];
  let at = 0;
  for (const size of sizes) {
    if (at >= n.length) break;
    out.push(n.slice(at, at + size));
    at += size;
  }
  return out.join(" ");
};

/** "0428", "04/28", "4/2028" as month and two-digit year; undefined while it isn't one. */
export const parseExpiry = (text: string): { month: string; year: string } | undefined => {
  const m = /^\s*(\d{1,2})\s*[/\-. ]?\s*(\d{2}|\d{4})\s*$/u.exec(text.length === 4 && /^\d{4}$/u.test(text) ? `${text.slice(0, 2)}/${text.slice(2)}` : text);
  if (m === null) return undefined;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return undefined;
  return { month: String(month).padStart(2, "0"), year: m[2]!.slice(-2) };
};

/** What the expiry field shows while it's typed: the slash put in after the month. */
export const typeExpiry = (text: string, before: string): string => {
  const d = digits(text).slice(0, 4);
  // A backspace over the slash takes the month's last digit with it.
  if (text.length < before.length && before.endsWith("/") && !text.includes("/")) return d.slice(0, 1);
  if (d.length === 1 && Number(d) > 1) return `0${d}/`;
  return d.length >= 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
};

/** Whether a card that runs out at the end of `month`/`year` (YY) is still good at `now`. */
export const expired = (month: string, year: string, now: Date): boolean => {
  const y = 2000 + Number(year);
  const m = Number(month);
  return y < now.getFullYear() || (y === now.getFullYear() && m < now.getMonth() + 1);
};

export const cvcOk = (cvc: string, brand: Brand | undefined): boolean => (brand === "Amex" ? /^[0-9]{4}$/u : /^[0-9]{3,4}$/u).test(cvc);

// ——— Logins and addresses ———

/** A site as a host: a pasted address cut to its host, lowercased, with no `www.`; undefined when it isn't one. */
export const hostOf = (text: string): string | undefined => {
  let s = text.trim().toLowerCase();
  if (s === "") return undefined;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "");
  s = s.replace(/^[^@/]*@/u, "");
  s = s.split(/[/?#]/u)[0] ?? "";
  s = s.replace(/:\d+$/u, "").replace(/\.$/u, "").replace(/^www\./u, "");
  // A site with no dot is refused by the hub (vault-design §4.1), so it is here too.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/u.test(s)) return undefined;
  return s;
};

/** The sites typed in one field, one per line or comma: each cut to its host, each once. */
export const sitesOf = (text: string): { sites: string[]; bad: string[] } => {
  const sites: string[] = [];
  const bad: string[] = [];
  for (const part of text.split(/[\n,]/u)) {
    if (part.trim() === "") continue;
    const host = hostOf(part);
    if (host === undefined) bad.push(part.trim());
    else if (!sites.includes(host)) sites.push(host);
  }
  return { sites, bad };
};

// ——— Variables ———

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
/** What fleetd sets itself: the hub refuses them (envNameReserved). */
const RESERVED = ["HOME", "PATH", "USER", "TMPDIR", "TMP", "TEMP"];
const RESERVED_PREFIX = ["FLEETD_"];
export const ENV_VALUE_MAX_BYTES = 64 * 1024;

/** Why a variable's name won't do, in the person's words; undefined when it will. */
export const envNameProblem = (name: string): string | undefined => {
  if (name === "") return undefined;
  if (!ENV_NAME.test(name)) return "Letters, digits and _ only, not starting with a digit.";
  if (RESERVED.includes(name) || RESERVED_PREFIX.some((p) => name.startsWith(p))) return `fleetd sets ${name} itself.`;
  return undefined;
};

/** UTF-8 bytes of a string, without TextEncoder (Hermes may lack it). */
export const utf8Bytes = (text: string): number => {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
};

/** `KEY=value` lines of a pasted .env: comments and blanks skipped, `export ` and one pair of quotes taken off. */
export const parseDotenv = (text: string): { vars: Array<{ name: string; value: string }>; bad: number } => {
  const vars: Array<{ name: string; value: string }> = [];
  let bad = 0;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/u.exec(line);
    if (m === null || envNameProblem(m[1]!) !== undefined) {
      bad++;
      continue;
    }
    let value = m[2]!;
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) value = value.slice(1, -1);
    const at = vars.findIndex((v) => v.name === m[1]);
    if (at >= 0) vars.splice(at, 1);
    vars.push({ name: m[1]!, value });
  }
  return { vars, bad };
};

// ——— Rows ———

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

let regionNames: Intl.DisplayNames | null | undefined;
const countryCache = new Map<string, string>();

/** A region's name for a two-letter country code, or the code when Intl can't name it. */
export const countryName = (code: string): string => {
  const upper = code.toUpperCase();
  const cached = countryCache.get(upper);
  if (cached !== undefined) return cached;
  let resolved = code;
  try {
    if (regionNames === undefined) {
      regionNames = typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(undefined, { type: "region" }) : null;
    }
    resolved = regionNames?.of(upper) ?? code;
  } catch {
    resolved = code;
  }
  countryCache.set(upper, resolved);
  return resolved;
};

/** The one quiet line under a row's label, from its readable metadata alone. */
export const rowLine = (item: Pick<VaultItemSummary, "kind" | "meta" | "envName"> & { readonly value?: string | undefined }): string => {
  const meta = item.meta as Record<string, unknown>;
  switch (item.kind) {
    case "login": {
      const sites = Array.isArray(meta.sites) ? meta.sites.filter((s): s is string => typeof s === "string") : [];
      return sites.length === 0 ? "No site" : sites.length === 1 ? sites[0]! : `${sites[0]!} +${String(sites.length - 1)}`;
    }
    case "card": {
      const last4 = str(meta.last4);
      return [brandWord(str(meta.brand)), last4 === undefined ? undefined : `••${last4}`].filter((x) => x !== undefined).join(" ");
    }
    case "address": {
      // Its lines are sealed: only its country is readable.
      const country = str(meta.country);
      return country === undefined ? "Address" : countryName(country);
    }
    case "env":
      // A plain one shows its value, as a setting does.
      return meta.secret === false ? (item.value === undefined || item.value === "" ? "Plain" : item.value) : "Secret";
  }
};

const BRAND_WORDS: Readonly<Record<string, string>> = { visa: "Visa", mastercard: "Mastercard", amex: "Amex", discover: "Discover", diners: "Diners", jcb: "JCB", unionpay: "UnionPay" };

/** The hub's brand (`visa`) as printed on the card; one it doesn't know is just a card. */
export const brandWord = (brand: string | undefined): string => (brand === undefined ? "Card" : (BRAND_WORDS[brand] ?? "Card"));

/** Why someone may not show an item, or change or delete it: only its creator or an admin may. */
export const NOT_SHOWN = "Only its creator or an admin can show it. Agents still fill it.";
export const NOT_CHANGED = "Only its creator or an admin can change or delete it.";

/** What the person may not do with an item, and why: undefined for what they may (the hub's canReveal, canEdit). */
export const offWhy = (item: Pick<VaultItemSummary, "canReveal" | "canEdit">): { show: string | undefined; change: string | undefined } => ({
  show: item.canReveal ? undefined : NOT_SHOWN,
  change: item.canEdit ? undefined : NOT_CHANGED,
});

/** The line under the set-aside section: why its items are there, and what to do with them. */
export const SET_ASIDE_WHY = "Yours from before the workspace vault. Only you see them and nothing uses them until you move them.";

/**
 * The title a row shows: a variable by its name, everything else by its label. A `request_secret` sink's item has an
 * internal name of the hub's (`sink:<kind>:<key>:<path>`), never shown: its label (its variable or secret key) is.
 */
export const titleOf = (item: Pick<VaultItemSummary, "kind" | "label" | "envName" | "meta">): string =>
  item.kind !== "env" || item.envName === undefined || item.meta.sink !== undefined || item.envName.startsWith("sink:") ? item.label : item.envName;

const matchesNormalized = (item: VaultItemSummary, q: string): boolean => {
  if (q === "") return true;
  if (titleOf(item).toLowerCase().includes(q)) return true;
  if (rowLine(item).toLowerCase().includes(q)) return true;
  const meta = item.meta as Record<string, unknown>;
  if (Array.isArray(meta.sites)) {
    for (let i = 0; i < meta.sites.length; i++) {
      const s = meta.sites[i];
      if (typeof s === "string" && s.toLowerCase().includes(q)) return true;
    }
  }
  // Preserve multi-token matching across title + line + sites when q contains spaces.
  if (q.includes(" ")) {
    const sites = Array.isArray(meta.sites) ? meta.sites.join(" ") : "";
    return `${titleOf(item)} ${rowLine(item)} ${sites}`.toLowerCase().includes(q);
  }
  return false;
};

/** Whether an item matches what was typed in the search bar: its title, its line, its sites. */
export const matches = (item: VaultItemSummary, query: string): boolean => matchesNormalized(item, query.trim().toLowerCase());

export interface Section {
  readonly kind: VaultKind;
  readonly header: string;
  readonly items: readonly VaultItemSummary[];
}

const compareTitles = (() => {
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Collator === "function") {
      const collator = new Intl.Collator();
      return (a: string, b: string) => collator.compare(a, b);
    }
  } catch {
    // Fall back to localeCompare when Intl.Collator isn't available.
  }
  return (a: string, b: string) => a.localeCompare(b);
})();

interface IndexedVaultItem {
  readonly item: VaultItemSummary;
  readonly title: string;
  readonly titleLower: string;
  readonly lineLower: string;
  readonly sitesLower: readonly string[];
  readonly haystack: string;
}

const indexCache = new WeakMap<readonly VaultItemSummary[], Readonly<Record<VaultKind, readonly IndexedVaultItem[]>>>();

const indexOf = (items: readonly VaultItemSummary[]): Readonly<Record<VaultKind, readonly IndexedVaultItem[]>> => {
  const cached = indexCache.get(items);
  if (cached !== undefined) return cached;
  const buckets: Record<VaultKind, IndexedVaultItem[]> = {
    login: [],
    card: [],
    address: [],
    env: [],
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.deletedMs !== undefined) continue;
    const bucket = buckets[item.kind];
    if (bucket === undefined) continue;
    const title = titleOf(item);
    const titleLower = title.toLowerCase();
    const lineLower = rowLine(item).toLowerCase();
    const meta = item.meta as Record<string, unknown>;
    const sitesLower: string[] = [];
    if (Array.isArray(meta.sites)) {
      for (let j = 0; j < meta.sites.length; j++) {
        const s = meta.sites[j];
        if (typeof s === "string") sitesLower.push(s.toLowerCase());
      }
    }
    const haystack = sitesLower.length === 0 ? `${titleLower} ${lineLower}` : `${titleLower} ${lineLower} ${sitesLower.join(" ")}`;
    bucket.push({ item, title, titleLower, lineLower, sitesLower, haystack });
  }
  for (const kind of KINDS) {
    if (buckets[kind].length > 1) buckets[kind].sort((a, b) => compareTitles(a.title, b.title));
  }
  indexCache.set(items, buckets);
  return buckets;
};

const indexedMatches = (entry: IndexedVaultItem, q: string, hasSpace: boolean): boolean => {
  if (entry.titleLower.includes(q) || entry.lineLower.includes(q)) return true;
  for (let i = 0; i < entry.sitesLower.length; i++) {
    if (entry.sitesLower[i]!.includes(q)) return true;
  }
  return hasSpace && entry.haystack.includes(q);
};

/** The list's sections, one per kind that has items matching the search, each sorted by title. */
export const sections = (items: readonly VaultItemSummary[], query: string): Section[] => {
  const q = query.trim().toLowerCase();
  const buckets = indexOf(items);
  const out: Section[] = [];
  if (q === "") {
    for (const kind of KINDS) {
      const bucket = buckets[kind];
      if (bucket.length === 0) continue;
      const matched: VaultItemSummary[] = [];
      for (let i = 0; i < bucket.length; i++) {
        const item = bucket[i]!.item;
        if (item.deletedMs === undefined) matched.push(item);
      }
      if (matched.length > 0) out.push({ kind, header: KIND_WORDS[kind].plural, items: matched });
    }
    return out;
  }
  const hasSpace = q.includes(" ");
  for (const kind of KINDS) {
    const bucket = buckets[kind];
    if (bucket.length === 0) continue;
    const matched: VaultItemSummary[] = [];
    for (let i = 0; i < bucket.length; i++) {
      const entry = bucket[i]!;
      if (entry.item.deletedMs === undefined && indexedMatches(entry, q, hasSpace)) matched.push(entry.item);
    }
    if (matched.length > 0) out.push({ kind, header: KIND_WORDS[kind].plural, items: matched });
  }
  return out;
};

/** The projects a set-aside variable may go to: every one not archived, by title. */
export const moveTargets = (projects: Readonly<Record<string, ProjectSummary>> | undefined): Array<{ key: string; title: string }> =>
  Object.entries(projects ?? {})
    .filter(([, p]) => !isArchived(p))
    .map(([key, p]) => ({ key, title: p.title }))
    .sort((a, b) => a.title.localeCompare(b.title));

// ——— Forms ———

/** Each kind's secret fields, in the order the item screen shows them, with their words and how they're shown. */
export interface FieldSpec {
  readonly key: string;
  readonly label: string;
  /** Shown as dots until revealed. Plain fields of a card or address are still sealed, so revealed too. */
  readonly masked: boolean;
}

export const FIELDS: Readonly<Record<VaultKind, readonly FieldSpec[]>> = {
  login: [
    { key: "username", label: "User name", masked: false },
    { key: "password", label: "Password", masked: true },
    { key: "totp", label: "Verification code", masked: true },
    { key: "notes", label: "Notes", masked: true },
  ],
  card: [
    { key: "name", label: "Name on card", masked: false },
    { key: "number", label: "Number", masked: true },
    { key: "expiry", label: "Expires", masked: false },
    { key: "cvc", label: "Security code", masked: true },
  ],
  address: [
    { key: "name", label: "Name", masked: false },
    { key: "organization", label: "Company", masked: false },
    { key: "line1", label: "Street", masked: false },
    { key: "line2", label: "Apartment, suite", masked: false },
    { key: "postalCode", label: "Postal code", masked: false },
    { key: "city", label: "City", masked: false },
    { key: "region", label: "State or region", masked: false },
    { key: "country", label: "Country", masked: false },
    { key: "phone", label: "Phone", masked: false },
    { key: "email", label: "Email", masked: false },
  ],
  env: [{ key: "value", label: "Value", masked: true }],
};

/** The fields the hub keeps sealed for a kind: a card's expiry is its month and year. */
export const sealedFields = (kind: VaultKind): string[] => (kind === "card" ? ["name", "number", "month", "year", "cvc"] : FIELDS[kind].map((f) => f.key));

/**
 * The fields an edit may take away (Clear in the edit sheet), as the desktop's: what an item can do without. A card's
 * number and expiry, an address's street, city and country, and a variable's value are only ever replaced.
 */
export const CLEARABLE: Readonly<Record<VaultKind, readonly string[]>> = {
  login: ["username", "password", "totp", "notes"],
  card: ["name", "cvc"],
  address: ["name", "organization", "line2", "postalCode", "region", "phone", "email"],
  env: [],
};

/**
 * A form as the person left it: every field as typed, plus the label, sites and (a variable's) name and secrecy, and on
 * an edit the fields to take away.
 */
export interface Draft {
  readonly kind: VaultKind;
  readonly label: string;
  readonly sites: string;
  readonly envName: string;
  readonly secret: boolean;
  /** A bot's secret variable's: who gets it. */
  readonly reach: Reach;
  readonly fields: Readonly<Record<string, string>>;
  readonly cleared: readonly string[];
}

export const emptyDraft = (kind: VaultKind): Draft => ({ kind, label: "", sites: "", envName: "", secret: true, reach: "all", fields: {}, cleared: [] });

/** A field marked to be taken away, or not again; typing into it unmarks it (VaultEdit's `set`). */
export const toggleCleared = (d: Draft, key: string): Draft =>
  d.cleared.includes(key) ? { ...d, cleared: d.cleared.filter((k) => k !== key) } : { ...d, cleared: [...d.cleared, key], fields: { ...d.fields, [key]: "" } };

export interface Checked {
  /**
   * What goes to the hub sealed: only the fields typed, and "" for each one cleared (an edit merges them into the
   * stored ones, "" taking a field away).
   */
  readonly secret: Record<string, string>;
  /** The readable part. */
  readonly label: string;
  readonly sites: readonly string[];
  readonly envName?: string;
  readonly secretEnv?: boolean;
}

/**
 * The draft checked: what to send, or the first problem in the person's words. `editing`: an item that has its fields
 * already, so a field left empty stays as it is rather than being required.
 */
export const check = (d: Draft, editing: boolean, now: Date): { ok: true; value: Checked } | { ok: false; problem: string } => {
  const f = (k: string) => (d.fields[k] ?? "").trim();
  const secret: Record<string, string> = {};
  const put = (k: string, v: string) => {
    if (v !== "") secret[k] = v;
  };
  let label = d.label.trim();
  const { sites, bad } = sitesOf(d.sites);
  switch (d.kind) {
    case "login": {
      if (bad.length > 0) return { ok: false, problem: `${bad[0]!} isn't a website.` };
      if (!editing && sites.length === 0) return { ok: false, problem: "Add the website it signs in to." };
      if (!editing && f("password") === "" && f("username") === "") return { ok: false, problem: "Add a user name or a password." };
      put("username", f("username"));
      // A password is kept exactly as typed: spaces may be part of it.
      if ((d.fields.password ?? "") !== "") secret.password = d.fields.password!;
      // Only a key that makes codes: the hub refuses any other, and the item screen shows its code.
      const totp = totpKeyProblem(f("totp"));
      if (totp !== undefined) return { ok: false, problem: totp };
      put("totp", f("totp").replace(/\s/gu, ""));
      put("notes", f("notes"));
      if (label === "") label = sites[0] ?? "";
      break;
    }
    case "card": {
      const number = digits(f("number"));
      if (number !== "" || !editing) {
        if (!luhn(number)) return { ok: false, problem: "That card number doesn't look right." };
        secret.number = number;
      }
      const exp = f("expiry");
      if (exp !== "" || !editing) {
        const e = parseExpiry(exp);
        if (e === undefined) return { ok: false, problem: "Type the expiry as MM/YY." };
        if (expired(e.month, e.year, now)) return { ok: false, problem: "That card has expired." };
        secret.month = e.month;
        secret.year = e.year;
      }
      const cvc = f("cvc");
      if (cvc !== "" || !editing) {
        if (!cvcOk(cvc, number === "" ? undefined : brandOf(number))) return { ok: false, problem: "The security code is the 3 or 4 digits on the card." };
        secret.cvc = cvc;
      }
      put("name", f("name"));
      if (label === "" && !editing) label = `${brandOf(number) ?? "Card"} ••${number.slice(-4)}`;
      break;
    }
    case "address": {
      for (const k of sealedFields("address")) put(k, f(k));
      if (f("country") !== "") {
        if (!/^[A-Za-z]{2}$/u.test(f("country"))) return { ok: false, problem: "Type the country as its two-letter code, like DE or US." };
        secret.country = f("country").toUpperCase();
      }
      if (!editing && (f("line1") === "" || f("city") === "" || f("country") === "")) return { ok: false, problem: "Add the street, city and country." };
      if (bad.length > 0) return { ok: false, problem: `${bad[0]!} isn't a website.` };
      if (label === "" && !editing) label = "Home";
      break;
    }
    case "env": {
      const name = d.envName.trim();
      if (!editing) {
        if (name === "") return { ok: false, problem: "Give it a name." };
        const why = envNameProblem(name);
        if (why !== undefined) return { ok: false, problem: why };
      }
      // A value is kept exactly as typed, but the empty one means "unchanged" on an edit.
      const value = d.fields.value ?? "";
      if (!editing && value === "") return { ok: false, problem: "Give it a value." };
      if (utf8Bytes(value) > ENV_VALUE_MAX_BYTES) return { ok: false, problem: "Values are up to 64 KB." };
      if (value.includes("\u0000")) return { ok: false, problem: "A value can't hold a NUL character." };
      if (value !== "") secret.value = value;
      return { ok: true, value: { secret, label: name || label, sites: [], envName: name, secretEnv: d.secret } };
    }
  }
  if (label === "") return { ok: false, problem: "Give it a name." };
  // Only on an edit, and only what may go: a field typed into again isn't cleared.
  if (editing) for (const k of d.cleared) if (CLEARABLE[d.kind].includes(k) && secret[k] === undefined) secret[k] = "";
  return { ok: true, value: { secret, label, sites } };
};

/** A revealed card's fields as the item screen shows them: the number grouped, the expiry as MM/YY. */
export const shownFields = (kind: VaultKind, revealed: Readonly<Record<string, string>>): Record<string, string> => {
  if (kind !== "card") return { ...revealed };
  const { month, year, number, ...rest } = revealed;
  return { ...rest, ...(number === undefined ? {} : { number: groupNumber(number) }), ...(month === undefined || year === undefined ? {} : { expiry: `${month}/${year}` }) };
};

/** Which sealed fields a shown field opens: a card's expiry is two. */
export const fieldsFor = (kind: VaultKind, key: string): string[] => (kind === "card" && key === "expiry" ? ["month", "year"] : [key]);

/** What Copy puts on the clipboard for a shown field: a card number without its spaces. */
export const copyText = (key: string, shown: string): string => (key === "number" ? digits(shown) : shown);

/** Which fields the item has, from its metadata (`fields`), when the hub says; else all of its kind's. */
export const presentFields = (item: Pick<VaultItemSummary, "kind" | "meta">): FieldSpec[] => {
  const listed = (item.meta as Record<string, unknown>).fields;
  if (!Array.isArray(listed)) return [...FIELDS[item.kind]];
  return FIELDS[item.kind].filter((f) => fieldsFor(item.kind, f.key).some((k) => listed.includes(k)));
};

/** An item's sites, from its metadata. */
export const sitesMeta = (item: Pick<VaultItemSummary, "meta">): string[] => {
  const s = (item.meta as Record<string, unknown>).sites;
  return Array.isArray(s) ? s.filter((x): x is string => typeof x === "string") : [];
};

/** Whether a variable is a secret one (masked, revealed behind Face ID) or plain (shown as it is). */
export const isSecretEnv = (item: Pick<VaultItemSummary, "kind" | "meta">): boolean => item.kind === "env" && (item.meta as Record<string, unknown>).secret !== false;

/** How long a revealed value stays on screen, and the clipboard keeps a copied one. */
export const REVEAL_MS = 30_000;
export const CLIPBOARD_MS = 60_000;

// ——— Activity ———

const ACTION_WORDS: Readonly<Record<string, string>> = {
  fill: "Filled",
  fill_refused: "Fill refused",
  inject: "Given to an agent",
  deliver: "Sent to a machine",
  reveal: "Shown",
  create: "Added",
  update: "Changed",
  delete: "Deleted",
  restore: "Restored",
  share: "Shared",
  unshare: "No longer shared",
  kept_for_orders: "Kept for named orders",
  for_every_agent: "Given to every agent",
  named_for_order: "Named for an order",
  import: "Imported from 1Password",
  purchase: "Paid",
  rotate: "Key rotated",
  unlock: "Vault unlocked",
};

/** One audit row as the item screen's Activity shows it: what happened, then where and by whom. Never a value. */
export const auditLine = (e: VaultAuditEntry, projectName: (machineId: string, projectId: string) => string | undefined): { title: string; detail: string | undefined } => {
  const data = e.data as Record<string, unknown>;
  const base = ACTION_WORDS[e.action] ?? sentence(e.action.replace(/_/gu, " "));
  const to = (e.action === "share" || e.action === "unshare") && Array.isArray(data.to) ? targetsWords(data.to as string[], projectName) : undefined;
  const title = to === undefined ? base : `${base} with ${to}`;
  const where = str(data.site);
  const project = e.machineId === undefined || e.projectId === undefined ? undefined : projectName(e.machineId, e.projectId);
  // A refusal or failure says why, in the hub's words.
  const why = e.outcome === "refused" || e.outcome === "failed" ? (str(data.message) ?? e.outcome) : undefined;
  const parts = [where, project, e.taskId, why === undefined ? undefined : sentence(why)];
  const detail = parts.filter((x) => x !== undefined && x !== "").join(", ");
  return { title, detail: detail === "" ? undefined : detail };
};

const sentence = (s: string): string => (s === "" ? s : s[0]!.toUpperCase() + s.slice(1));

/** How a lead's import proposal went, as the line its card leaves in the chat; undefined while it's open. */
export const importOutcome = (card: Pick<VaultImportCard, "state" | "imported">): string | undefined => {
  if (card.state === "open") return undefined;
  if (card.state === "dismissed") return "Not imported";
  const n = card.imported;
  return n === undefined ? "Imported into the vault" : `Imported ${String(n)} ${n === 1 ? "item" : "items"} into the vault`;
};

// ——— Used by: which bots get a bot's variable ———

type Ref = { readonly machineId: string; readonly projectId: string };

/** Whether a variable has a Used by: a bot's own, not an order's or a request's file. */
export const shareable = (item: Pick<VaultItemSummary, "kind" | "scope" | "meta" | "deletedMs">): boolean =>
  item.kind === "env" && item.scope === "project" && (item.meta as Record<string, unknown>).sink === undefined && item.deletedMs === undefined;

// ——— Given to: which agents of a bot get its secret variable (vault_save's reach) ———

/** Who gets a bot's secret variable: every agent of the bot, or only the agents of the orders that name it. */
export type Reach = "all" | "orders";

/** Whether a variable has a Given to: a bot's own secret variable. A plain one, an order's and a file's have none. */
export const hasReach = (item: Pick<VaultItemSummary, "kind" | "scope" | "meta" | "deletedMs">): boolean => shareable(item) && isSecretEnv(item);

const ordersOf = (item: Pick<VaultItemSummary, "meta">): unknown[] | undefined => {
  const orders = (item.meta as { orders?: unknown }).orders;
  return Array.isArray(orders) ? orders : undefined;
};

export const reachOf = (item: Pick<VaultItemSummary, "meta">): Reach => (ordersOf(item) === undefined ? "all" : "orders");

/** Given to in two words, as a list's row says it. */
export const reachWords = (reach: Reach): string => (reach === "orders" ? "Named orders only" : "Every agent");

/** What the switch that sets it says it means, on or off. */
export const reachLine = (reach: Reach): string =>
  reach === "orders" ? "Only the agents of orders the bot's lead names it for get it. Until then, no agent has it." : "Every agent of this bot gets it.";

/** What a save sends as a variable's Given to: nothing unless it changes. A plain one, shown in every list, is every agent's. */
export const reachSent = (d: Pick<Draft, "secret" | "reach">, item: Pick<VaultItemSummary, "meta"> | undefined): Reach | undefined => {
  const next: Reach = d.secret ? d.reach : "all";
  return next === (item === undefined ? "all" : reachOf(item)) ? undefined : next;
};

/** Given to as a variable's own page says it: who gets it, and how many open orders name it now. */
export const givenTo = (item: Pick<VaultItemSummary, "meta">): string => {
  const n = ordersOf(item)?.length;
  if (n === undefined) return "Every agent of the bots that use it.";
  return `Only the agents of orders that name it: ${n === 0 ? "none open now" : n === 1 ? "1 open now" : `${String(n)} open now`}.`;
};

/** A variable's Used by: its own bot only, every bot, or the bots it names. */
export type UsedBy = "bot" | "all" | readonly Ref[];

export const usedByOf = (item: Pick<VaultItemSummary, "meta">): UsedBy => {
  const u = (item.meta as { usedBy?: unknown }).usedBy;
  return u === "all" ? "all" : Array.isArray(u) && u.length > 0 ? (u as Ref[]) : "bot";
};

const sameRef = (a: Ref, b: Ref) => a.machineId === b.machineId && a.projectId === b.projectId;
const listWords = (xs: readonly string[]): string => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1] ?? ""}`);

/** Whether `r` gets the variable as `u` has it. */
export const uses = (u: UsedBy, r: Ref): boolean => u === "all" || (u !== "bot" && u.some((x) => sameRef(x, r)));

/** What vault_save takes after a tap: one of the three, or a bot ticked or unticked. */
export const usedByAfter = (now: UsedBy, pick: "bot" | "all" | Ref): "all" | Ref[] => {
  if (pick === "bot") return [];
  if (pick === "all") return "all";
  const named = now === "bot" || now === "all" ? [] : now;
  return named.some((r) => sameRef(r, pick)) ? named.filter((r) => !sameRef(r, pick)) : [...named, { machineId: pick.machineId, projectId: pick.projectId }];
};

/** On a bot's Vault (its key, `machine/project`), a variable another bot shares with it: that bot. */
export const sharedFrom = (key: string | undefined, item: Pick<VaultItemSummary, "machineId" | "projectId" | "scope">): Ref | undefined =>
  key !== undefined && item.scope === "project" && item.machineId !== undefined && item.projectId !== undefined && key !== `${item.machineId}/${item.projectId}`
    ? { machineId: item.machineId, projectId: item.projectId }
    : undefined;

/** An audit row's `to` in words: the bots, or all bots for `*`. */
export const targetsWords = (to: readonly string[], projectName: (machineId: string, projectId: string) => string | undefined): string =>
  to.includes("*")
    ? "all bots"
    : listWords(
        to.map((t) => {
          const [m = "", p = ""] = t.split("/");
          return projectName(m, p) ?? p;
        }),
      );
