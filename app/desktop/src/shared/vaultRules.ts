// The vault's rules both apps go by, with no UI: a card's number and age, a login's site cut from a pasted address, each
// kind's fields and which an edit may clear, who a bot's variable is used by and given to, and an audit row's words.
// What an app says or shows its own way stays in its own model (renderer/screens/settings/vaultModel.ts, and the phone's
// screens/vault/model.ts).
import type { ProjectRef, VaultImportCard, VaultItemSummary, VaultUsedBy } from "./contracts/contracts";

type Meta = Pick<VaultItemSummary, "meta">;

/** A kind as a filter's word or a section's header, a row in the + menu, and a form's title. */
export const KIND_WORDS = {
  login: { plural: "Logins", one: "Login" },
  card: { plural: "Cards", one: "Card" },
  address: { plural: "Addresses", one: "Address" },
  env: { plural: "Variables", one: "Variable" },
} as const;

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

/** The number in groups as it's printed on the card: 4-6-5 for Amex (34, 37), fours for the rest. */
export const groupNumber = (number: string): string => {
  const n = digits(number).slice(0, 19);
  const sizes = /^3[47]/u.test(n) ? [4, 6, 5] : [4, 4, 4, 4, 3];
  const out: string[] = [];
  let at = 0;
  for (const size of sizes) {
    if (at >= n.length) break;
    out.push(n.slice(at, at + size));
    at += size;
  }
  return out.join(" ");
};

/** Whether a card that runs out at the end of `month`/`year` (YY or YYYY) is past it at `now`. */
export const expired = (month: string, year: string, now: Date): boolean => {
  const y = Number(year.length === 2 ? `20${year}` : year);
  const m = Number(month);
  return y < now.getFullYear() || (y === now.getFullYear() && m < now.getMonth() + 1);
};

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

/** An item's sites, from its metadata. */
export const sitesMeta = (item: Meta): string[] => {
  const sites: unknown = item.meta.sites;
  return Array.isArray(sites) ? sites.filter((x): x is string => typeof x === "string") : [];
};

// ——— Fields ———

export const CARD_FIELDS = [
  { key: "name", label: "Name on card", masked: false },
  { key: "number", label: "Number", masked: true },
  { key: "expiry", label: "Expires", masked: false },
  { key: "cvc", label: "Security code", masked: true },
] as const;

/** An address's fields after its name, which each app labels its own way. */
export const ADDRESS_FIELDS = [
  { key: "organization", label: "Company", masked: false },
  { key: "line1", label: "Street", masked: false },
  { key: "line2", label: "Apartment, suite", masked: false },
  { key: "postalCode", label: "Postal code", masked: false },
  { key: "city", label: "City", masked: false },
  { key: "region", label: "State or region", masked: false },
  { key: "country", label: "Country", masked: false },
  { key: "phone", label: "Phone", masked: false },
  { key: "email", label: "Email", masked: false },
] as const;

/**
 * The fields an edit may clear, each a form field's key: the optional ones. A card's number and expiry, an address's
 * street, city and country, and a variable's value are only ever replaced.
 */
export const CLEARABLE: Readonly<Record<keyof typeof KIND_WORDS, readonly string[]>> = {
  login: ["username", "password", "totp", "notes"],
  card: ["name", "cvc"],
  address: ["name", "organization", "line2", "postalCode", "region", "phone", "email"],
  env: [],
};

/** Which sealed fields a shown field opens: a card's expiry is two. */
export const fieldsFor = (kind: string, key: string): string[] => (kind === "card" && key === "expiry" ? ["month", "year"] : [key]);

/** How long a revealed value stays on screen. */
export const REVEAL_MS = 30_000;

// ——— Variables ———

/** Whether a variable is a secret one (masked, revealed behind the device's own check) or plain (shown as it is). */
export const isSecretEnv = (item: Pick<VaultItemSummary, "kind" | "meta">): boolean => item.kind === "env" && item.meta.secret !== false;

/** Whether a variable has a Used by: a bot's own variable, not an order's and not a request's file. */
export const shareable = (item: Pick<VaultItemSummary, "kind" | "scope" | "meta" | "deletedMs">): boolean =>
  item.kind === "env" && item.scope === "project" && item.meta.sink === undefined && item.deletedMs === undefined;

// Given to: which agents of a bot get its secret variable (vault_save's reach).

/** Who gets a bot's secret variable: every agent of the bot, or only the agents of the orders that name it. */
export type Reach = "all" | "orders";

/** Whether a variable has a Given to: a bot's own secret variable. A plain one, an order's and a file's have none. */
export const hasReach = (item: Pick<VaultItemSummary, "kind" | "scope" | "meta" | "deletedMs">): boolean => shareable(item) && isSecretEnv(item);

export const reachOf = (item: Meta): Reach => (Array.isArray(item.meta.orders) ? "orders" : "all");

/** Given to in two words, as a list's row says it. */
export const reachWords = (reach: Reach): string => (reach === "orders" ? "Named orders only" : "Every agent");

/** What the switch that sets it says it means, on or off. */
export const reachLine = (reach: Reach): string =>
  reach === "orders" ? "Only the agents of orders the bot's lead names it for get it. Until then, no agent has it." : "Every agent of this bot gets it.";

/** What a save sends as a variable's Given to: nothing unless it changes. A plain one, shown in every list, is every agent's. */
export const reachSent = (d: { readonly secret: boolean; readonly reach: Reach }, item: Meta | undefined): Reach | undefined => {
  const next: Reach = d.secret ? d.reach : "all";
  return next === (item === undefined ? "all" : reachOf(item)) ? undefined : next;
};

/** Given to as a variable's own page says it: who gets it, and how many open orders name it now. */
export const givenTo = (item: Meta): string => {
  if (reachOf(item) === "all") return "Every agent of the bots that use it.";
  const n = item.meta.orders?.length ?? 0;
  return `Only the agents of orders that name it: ${n === 0 ? "none open now" : n === 1 ? "1 open now" : `${String(n)} open now`}.`;
};

// Used by: which bots get a bot's variable (vault_share, D492's variables shared within the workspace).

/** A variable's Used by: its own bot only, every bot, or the bots it names. */
export type UsedBy = "bot" | "all" | readonly ProjectRef[];

export const usedByOf = (item: Meta): UsedBy => {
  const u = item.meta.usedBy;
  return u === "all" ? "all" : Array.isArray(u) && u.length > 0 ? u : "bot";
};

export const sameRef = (a: ProjectRef, b: ProjectRef): boolean => a.machineId === b.machineId && a.projectId === b.projectId;

/** What vault_save takes after a pick in Used by: one of the three, or a bot ticked or unticked. */
export const usedByAfter = (now: UsedBy, pick: "bot" | "all" | ProjectRef): VaultUsedBy => {
  if (pick === "bot") return [];
  if (pick === "all") return "all";
  const named = now === "bot" || now === "all" ? [] : now;
  return named.some((r) => sameRef(r, pick)) ? named.filter((r) => !sameRef(r, pick)) : [...named, { machineId: pick.machineId, projectId: pick.projectId }];
};

/** "Shop", "Shop and Web", "Shop, Web and Docs". */
export const listWords = (xs: readonly string[]): string => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1] ?? ""}`);

// ——— Activity ———

/** An audit row's action once it went through. */
export const ACTION_WORDS: Readonly<Record<string, string>> = {
  fill: "Filled",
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

/** How a lead's import proposal went, as the line its card leaves in the chat; undefined while it's open. */
export const importOutcome = (card: Pick<VaultImportCard, "state" | "imported">): string | undefined => {
  if (card.state === "open") return undefined;
  if (card.state === "dismissed") return "Not imported";
  const n = card.imported;
  return n === undefined ? "Imported into the vault" : `Imported ${String(n)} ${n === 1 ? "item" : "items"} into the vault`;
};
