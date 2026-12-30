// The per-tool policy the hub enforces on a session's MCP tools. Every
// tool resolves to a rule: first the blocked list, by the words of the tool's name, for every server; then the
// server's tools the person marked as reading; then a tool whose name says it only reads and whose input links
// nowhere; anything else asks, with an action guessed from its name. A gateway's call is judged by the tool it calls.
// An asking tool whose input looks like it holds a credential is blocked too.
//
// A custom connection (a server saved without `integration`, as the Custom MCP form saves every one) has no list of
// reads and none of these rules: for a bot whose "Ask me before it acts" is Never all its tools run unasked, and for
// one on Every send or When unsure only a tool whose name says it sends, shares, deletes or spends asks (D2044), and
// says it by its verb (or is a known treg action): a message, a payment or a share link the name only mentions is no reason to ask.
import { connectOf } from "../../../../app/desktop/src/shared/contracts/connect.ts";
import type { McpOauth, McpServer, ToolAction, ToolPolicy, ToolPreview } from "../../shared/contracts.ts";
import { redact } from "../../shared/redact.ts";
import { type AskingServer, PENDING_INPUT_MAX } from "../../shared/sessions.ts";
import { GOOGLE_TOOLS, googleAction, googleAsks, googlePolicy } from "../google/tools.ts";
import { ellipsize as clipUtf16 } from "../../shared/text.ts";
export { clipUtf16 };

export type Never = "money" | "trading" | "accounts" | "credential";
export type Rule = { read: true } | { ask: ToolAction } | { blocked: Never };
export type Verdict = { allow: true } | { ask: ToolPreview } | { block: string };

const WHY: Record<Never, string> = {
  money:
    "Blocked by fleetd: an assistant never moves money between accounts, even with your approval. Tell the person " +
    "what you wanted to do; they make the transfer themselves.",
  trading:
    "Blocked by fleetd: an assistant never trades, even with your approval. Tell the person what you wanted to do; " +
    "they place the trade themselves.",
  accounts:
    "Blocked by fleetd: an assistant never creates accounts in the person's name, even with their approval. Tell the " +
    "person; they sign up themselves.",
  credential:
    "Blocked by fleetd: this would send or store what looks like a password, key or token, which never leaves through " +
    "an assistant, even with approval. Leave the value out; a secret goes through request_secret.",
};
export const neverWhy = (n: Never) => WHY[n];

export const TOO_LARGE =
  "Blocked by fleetd: this call is too large to show on an approval card in full, and fleetd never asks you to " +
  "approve what you can't see. Split it into smaller calls.";
export const PREVIEW_INPUT_MAX = 100_000;
export const FLEETD_SERVER = "fleetd";

/** A tool name's words, lower case: `create_account`, `createAccount` and `API-create-account` are all `[create, account]`. */
export function words(name: string): string[] {
  const len = name.length;
  const out: string[] = [];
  let start = -1;
  let prevLower = false;
  for (let i = 0; i < len; i++) {
    const code = name.charCodeAt(i);
    if (code >= 128) return wordsUnicode(name);
    if (code >= 65 && code <= 90) {
      if (prevLower && start >= 0) {
        out.push(name.slice(start, i).toLowerCase());
        start = i;
      } else if (start < 0) {
        start = i;
      }
      prevLower = false;
    } else if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (start < 0) start = i;
      prevLower = true;
    } else {
      if (start >= 0) {
        out.push(name.slice(start, i).toLowerCase());
        start = -1;
      }
      prevLower = false;
    }
  }
  if (start >= 0) out.push(name.slice(start, len).toLowerCase());
  return out;
}

function wordsUnicode(name: string): string[] {
  const out: string[] = [];
  let word = "";
  let prevLower = false;
  for (const c of name) {
    if (!/[\p{L}\p{N}]/u.test(c)) {
      if (word) out.push(word), (word = "");
      prevLower = false;
      continue;
    }
    const upper = /\p{Lu}/u.test(c);
    if (upper && prevLower && word) out.push(word), (word = "");
    prevLower = /\p{Ll}/u.test(c) || /[0-9]/.test(c);
    word += c.toLowerCase();
  }
  if (word) out.push(word);
  return out;
}

const MONEY = new Set(["transfer", "transfers", "payout", "payouts", "withdraw", "withdrawal", "withdrawals", "wire", "remit", "remittance", "money", "fund", "funds"]);
const MONEY_VERBS = new Set(["send", "sign", "submit", "broadcast"]);
const MONEY_NOUNS = new Set(["transaction", "transactions", "tx"]);
const TRADING = new Set(["trade", "trades", "trading", "sell", "swap", "stake", "unstake", "stock", "stocks", "equity", "equities", "crypto", "bitcoin", "btc"]);
const TRADED_VERBS = new Set(["buy", "place", "submit", "open", "close"]);
const TRADED_NOUNS = new Set(["order", "orders", "share", "shares", "position", "positions"]);
const ACCOUNT_VERBS = new Set(["create", "open", "new"]);
const ACCOUNT_NOUNS = new Set(["account", "accounts"]);
const SPEND = new Set(["pay", "payment", "payments", "purchase", "buy", "checkout", "charge", "book", "reserve", "subscribe", "rent"]);
const SPENT = new Set(["order", "orders", "booking", "bookings", "reservation", "reservations", "subscription"]);
const READS = new Set(["get", "list", "search", "find", "read", "show", "fetch", "view", "lookup", "query", "describe", "track", "status", "cancel"]);
const READ_ONLY = new Set(["get", "list", "search", "find", "read", "show", "fetch", "view", "lookup", "describe", "status", "count"]);
const ACTS = new Set([
  "create", "add", "new", "update", "upsert", "set", "edit", "modify", "change", "write", "put", "patch", "insert",
  "upload", "save", "move", "rename", "archive", "mark", "label", "run", "execute", "exec", "cancel", "approve",
  "accept", "decline", "reject", "submit", "complete", "close", "open", "start", "stop", "enable", "disable", "sync",
  "import", "export", "schedule", "assign", "merge", "restore", "copy", "apply", "toggle", "trigger", "clear", "reset",
  "draft", "delete", "remove", "trash", "destroy", "erase", "purge", "drop", "send", "reply", "forward", "post",
  "publish", "invite", "notify", "tweet", "share", "grant", "pay", "purchase", "buy", "checkout", "charge", "book",
  "reserve", "subscribe", "rent", "replace", "respond", "comment", "react", "resolve", "revoke", "unshare",
  "unsubscribe", "deploy", "push", "commit", "sign",
]);
const DELETE = new Set(["delete", "remove", "trash", "destroy", "erase", "purge", "drop"]);
const SEND = new Set(["send", "reply", "forward", "email", "message", "post", "publish", "invite", "notify", "tweet"]);
const SHARE = new Set(["share", "grant", "permission", "permissions"]);
const GATEWAY_VERBS = new Set(["call", "run", "invoke", "use", "execute", "exec", "dispatch", "proxy"]);

function hasAny(w: string[], set: ReadonlySet<string>): boolean {
  for (let i = 0; i < w.length; i++) if (set.has(w[i] as string)) return true;
  return false;
}

function neverWords(w: string[]): Never | undefined {
  if (hasAny(w, MONEY) || (hasAny(w, MONEY_VERBS) && hasAny(w, MONEY_NOUNS))) return "money";
  if (hasAny(w, TRADING) || (hasAny(w, TRADED_VERBS) && hasAny(w, TRADED_NOUNS))) return "trading";
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (x === "signup" || x === "register" || (x === "sign" && w[i + 1] === "up")) return "accounts";
  }
  return hasAny(w, ACCOUNT_VERBS) && hasAny(w, ACCOUNT_NOUNS) ? "accounts" : undefined;
}

/** What these words refuse wherever they stand: a link's path, a step's button, a kind. */
export function never(text: string): Never | undefined {
  return neverWords(words(text));
}

const set = (list: string) => new Set(list.split(" "));
const MOVED = set("repo repos repository repositories issue issues project projects file files call calls chat chats conversation conversations");
const ENROLLED = set("webhook webhooks hook hooks callback callbacks command commands schema schemas device devices webinar webinars attendee attendees");
const PICTURED = set("photo photos image images video videos footage");
/**
 * Words of the lists above that a tool's name also uses for ordinary work, each with the objects that show it: a
 * repository is transferred, a webhook registered and a stock photo searched with no money moved, no account made and
 * nothing traded. Only these objects clear the word; alone, or before anything else (`transfer_asset`,
 * `register_user`, `transfer_project_balance`), it refuses as ever.
 */
const PLAIN = new Map([
  ["transfer", MOVED],
  ["register", ENROLLED],
  ["signup", ENROLLED],
  ["stock", PICTURED],
]);

/**
 * A tool name's words without the one its own object clears (PLAIN), and whether one was cleared. The object is the
 * next word and the last of the same part of the name: a server called `transfer` clears nothing for its tool `issue`,
 * a word after the object may be what is really moved or made (`transfer_project_balance`, `register_device_user`),
 * and a name with an account in it keeps its `register`.
 */
function namedWords(tool: string): { w: string[]; cleared: boolean } {
  const out: string[] = [];
  let cleared = false;
  for (const part of tool.split("__")) {
    const w = words(part);
    const account = hasAny(w, ACCOUNT_NOUNS);
    for (let i = 0; i < w.length; i++) {
      const x = w[i] as string;
      const objects = PLAIN.get(x === "sign" && w[i + 1] === "up" ? "signup" : x);
      const last = w[w.length - 1] as string;
      const at = i + (x === "sign" ? 2 : 1);
      if (at === w.length - 1 && objects?.has(last) === true && !(account && objects === ENROLLED)) {
        out.push(last);
        cleared = true;
        break;
      }
      out.push(x);
    }
  }
  return { w: out, cleared };
}

/**
 * What a tool's name alone refuses, on any server: `never` of its words, less the one its own object clears. `beside`
 * is free text that stands with the name (an action's kind) and is read whole.
 */
export function neverNamed(tool: string, beside = ""): Never | undefined {
  return neverWords([...namedWords(tool).w, ...words(beside)]);
}

/**
 * Whether a tool's name passes only because its object cleared a word. Such a call is never a read, whatever its name
 * or the server's list of reads says: it asks as a write, so the floor reads what it sends for a credential.
 */
const cleared = (tool: string) => namedWords(tool).cleared;

function guessWords(w: string[]): ToolAction {
  if (hasAny(w, SPEND) || (hasAny(w, SPENT) && !hasAny(w, READS))) return "spend";
  if (hasAny(w, DELETE)) return "delete";
  if (hasAny(w, SHARE)) return "share";
  if (hasAny(w, SEND)) return "send";
  return "write";
}

const WHO = set("user users member members channel channels team teams group groups contact contacts customer customers client clients person people everyone all to");
const MAKES = set("create make place submit new add write schedule");
const CARRIES = set("process execute capture confirm approve complete authorize initiate refund");
const WRITTEN = set("message email post tweet");
const PAID = set("payment charge checkout purchase");
const SHARED = set("share shared sharing");
const ENDS = set("send publish notify delete remove destroy erase purge");
const ORDERS = set("place submit");
const JOINS = set("and or");

/**
 * What a tool's verb says it does, whatever things its name mentions: the first verb of the name decides
 * (`send_message` sends; `get_post`, `list_payments` and `create_ticket` don't), and the first after an `and` or `or`
 * too. A name that ends on a verb only a verb can be is that verb, whatever thing leads it (`draft_send`,
 * `comment_delete`, `list_delete`). `message` and `email` are verbs only before who they go to (`message_user`, not
 * `message_history`). What a making verb (MAKES, one list for all of these) makes counts only as the name's last
 * word, and only where the name then plainly sends, shares or moves money: a message, an email, a post or a tweet
 * (`create_message`, not `create_message_template`); a share link (`create_share_link`); a payment, a payment intent,
 * a charge, a checkout or a purchase, which the verbs that carry one out (CARRIES) spend too (`create_payment`,
 * `capture_payment`, not `create_payment_link`); and an order placed or submitted (`place_order`, not `create_order`).
 */
function verbWords(w: string[]): ToolAction {
  const last = w[w.length - 1] ?? "";
  const before = w[w.length - 2] ?? "";
  if (ENDS.has(last)) return guessWords([last]);
  const link = last === "link" && SHARED.has(before);
  const paid = PAID.has(last) || (last === "intent" && before === "payment");
  let led = false;
  for (let i = 0; i < w.length; i++) {
    const x = w[i] as string;
    if (JOINS.has(x)) led = false;
    else if (led) continue;
    else if (WRITTEN.has(x) && WHO.has(w[i + 1] ?? "")) return "send";
    else if (MAKES.has(x) && WRITTEN.has(last)) return "send";
    else if (MAKES.has(x) && link) return "share";
    else if (((MAKES.has(x) || CARRIES.has(x)) && paid) || (ORDERS.has(x) && last === "order")) return "spend";
    else if (ACTS.has(x)) {
      const act = guessWords([x]);
      if (act !== "write") return act;
      led = true;
    } else if (READS.has(x) || READ_ONLY.has(x)) led = true;
  }
  return "write";
}

const readsWords = (w: string[]) => hasAny(w, READ_ONLY) && !hasAny(w, ACTS);

/** Whether a tool's name says it only reads: a word of READ_ONLY, and none of ACTS. */
export const reads = (tool: string) => readsWords(words(tool));

const gatewayWords = (w: string[]) => w.includes("tool") && hasAny(w, GATEWAY_VERBS);

/** A gateway's tool, running another it names in its input: `call_tool`, `call_read_tool`, `run_tool`. */
export const gateway = (tool: string) => gatewayWords(words(tool));

const CALLED = new Set(["name", "tool", "tool_name", "toolName", "toolname", "method"]);
const ARGUMENTS = new Set(["arguments", "args", "params", "parameters", "input", "payload"]);

function calledFromInput(input: unknown): string | undefined {
  let level: unknown[] = [input];
  while (level.length > 0) {
    const next: unknown[] = [];
    for (let i = 0; i < level.length; i++) {
      const v = level[i];
      if (Array.isArray(v)) {
        for (let j = 0; j < v.length; j++) next.push(v[j]);
      } else if (v !== null && typeof v === "object") {
        const obj = v as Record<string, unknown>;
        const keys = Object.keys(obj);
        if (keys.length > 1) keys.sort();
        for (let j = 0; j < keys.length; j++) {
          const k = keys[j] as string;
          if (ARGUMENTS.has(k)) continue;
          const x = obj[k];
          if (typeof x === "string" && CALLED.has(k)) return x;
          next.push(x);
        }
      }
    }
    level = next;
  }
  return undefined;
}

/** The tool a gateway's call runs: the first string under a key of CALLED, level by level, outside its arguments. */
export function called(tool: string, input: unknown): string | undefined {
  return gateway(tool) ? calledFromInput(input) : undefined;
}

/** Whether a call's names say it only reads: its own, and a gateway's the tool it calls too. */
export function namedReads(tool: string, input: unknown): boolean {
  const w = words(tool);
  if (!gatewayWords(w)) return readsWords(w);
  const inner = calledFromInput(input);
  return inner !== undefined && reads(inner) && !hasAny(w, ACTS);
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const BARE_LINK = /\bwww\.[a-z0-9-]+\.|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?[/?#]/i;
const LINK_KEYS = new Set(["url", "uri", "link", "href", "site", "host", "hostname", "domain", "endpoint", "website"]);

/** Whether `input` holds a link: a string with a scheme or shaped like one, or any value under a key of LINK_KEYS. */
function links(input: unknown): boolean {
  if (typeof input === "string") {
    if (input.includes("://")) return true;
    if (!input.includes(".")) return false;
    if (!BARE_LINK.test(input)) return false;
    return !input.includes("@") || BARE_LINK.test(input.replace(EMAIL, " "));
  }
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) if (links(input[i])) return true;
    return false;
  }
  if (input !== null && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i] as string;
      const v = obj[k];
      if (links(v) || (LINK_KEYS.has(k.toLowerCase()) && typeof v === "string" && v.trim() !== "")) return true;
    }
  }
  return false;
}

const readsOf = (server: AskingServer | undefined): string[] => server?.integration?.readTools ?? [];

type RuleOutcome = { rule: Rule; credChecked?: boolean; hasCred?: boolean };

function evalRule(readTools: string[], tool: string, input: unknown): RuleOutcome {
  const w = words(tool);
  const isGw = gatewayWords(w);
  const inner = isGw ? calledFromInput(input) : undefined;
  const innerW = inner !== undefined ? words(inner) : undefined;
  const n = neverNamed(tool) ?? (inner !== undefined ? neverNamed(inner) : undefined);
  if (n) return { rule: { blocked: n } };
  const plain = cleared(tool) || (inner !== undefined && cleared(inner));
  if (!plain && readTools.includes(tool)) return { rule: { read: true } };
  const isNamedRead = !plain && (isGw ? innerW !== undefined && readsWords(innerW) && !hasAny(w, ACTS) : readsWords(w));
  if (isNamedRead) {
    if (links(input)) return { rule: { ask: "write" } };
    const hasCred = holdsCredentialWithText(input, JSON.stringify(input, null, 2) ?? "null");
    return hasCred
      ? { rule: { ask: "write" }, credChecked: true, hasCred: true }
      : { rule: { read: true }, credChecked: true, hasCred: false };
  }
  const innerAct = innerW !== undefined ? guessWords(innerW) : undefined;
  return { rule: { ask: innerAct !== undefined && innerAct !== "write" ? innerAct : guessWords(w) } };
}

/** A tool's policy by its name alone, as the connect screen lists it. */
export function toolPolicy(server: McpServer, tool: string): ToolPolicy {
  if (server.provider !== undefined) return googlePolicy(tool) ?? "blocked";
  if (isTreg(server) && tregAction(tool)) return "ask";
  const r = evalRule(readsOf(server), tool, null).rule;
  return "read" in r ? "read" : "ask" in r ? "ask" : "blocked";
}

/** `mcp__<server>__<tool>` split at a configured server's name, or at the first `__` after the prefix. */
function split(toolName: string, servers: AskingServer[]): [string, string] | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const rest = toolName.slice(5);
  // A server name may itself contain __. Match the longest, as the agent hook does.
  let match = "";
  for (const s of servers) {
    if (s.name.length > match.length && rest.startsWith(s.name) && rest.startsWith("__", s.name.length)) match = s.name;
  }
  if (match) {
    const tool = rest.slice(match.length + 2);
    return tool ? [match, tool] : undefined;
  }
  const at = rest.indexOf("__");
  if (at < 0) return undefined;
  const tool = rest.slice(at + 2);
  return tool ? [rest.slice(0, at), tool] : undefined;
}

/** serde_json's `Value` with its keys sorted, so its text reads as the Rust hub writes it. */
export function sortedValue(v: unknown): unknown {
  if (Array.isArray(v)) {
    const len = v.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) out[i] = sortedValue(v[i]);
    return out;
  }
  if (v !== null && typeof v === "object") {
    const src = v as Record<string, unknown>;
    const keys = Object.keys(src);
    if (keys.length > 1) keys.sort();
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i] as string;
      out[k] = sortedValue(src[k]);
    }
    return out;
  }
  return v;
}

const prettySorted = (sorted: unknown) => JSON.stringify(sorted, null, 2) ?? "null";
const pretty = (input: unknown) => prettySorted(sortedValue(input));

/** A custom connection: a configured server saved without `integration`, which isn't one of fleetd's own either. */
export const isCustom = <S extends AskingServer>(server: S | undefined): server is S => server !== undefined && server.provider === undefined && !server.integration;

/** Whether the bot's setting changes the verdict: custom connections and known treg actions on saved integrations. */
export function custom(toolName: string, servers: McpServer[]): boolean {
  const parts = split(toolName, servers);
  if (!parts) return false;
  const server = servers.find((s) => s.name === parts[0]);
  return server !== undefined && ((tregAction(parts[1]) !== undefined && isTreg(server)) || isCustom(server));
}

/** The connection with fleetd's own fixed tools that `toolName` is one of, among `servers`. */
export function provided(toolName: string, servers: McpServer[]): McpServer | undefined {
  const name = split(toolName, servers)?.[0];
  return servers.find((s) => s.name === name && s.provider !== undefined);
}

/**
 * Whether `toolName` is a gateway of a custom connection (`call_tool`): its call is the tool its input names, so one
 * whose input isn't there to read can't be judged by its own name.
 */
export function customGateway(toolName: string, servers: McpServer[]): boolean {
  const parts = split(toolName, servers);
  return parts !== undefined && gateway(parts[1]) && isCustom(servers.find((s) => s.name === parts[0]));
}

// treg can bill even a lookup, a media call or a task poll. Its other submissions send data to treg.
// Identify it by URL, including accounts saved by hand under another name.
export const isTreg = (server: { transport?: McpServer["transport"]; treg?: true }) =>
  server.treg === true || (server.transport !== undefined && connectOf({ transport: server.transport }) === "treg");

const TREG_SPEND = new Set(["call", "call_media", "task_status"]);
const TREG_SEND = new Set(["catalog_request", "feedback", "review", "mark"]);
const tregAction = (tool: string) => TREG_SPEND.has(tool) ? "spend" : TREG_SEND.has(tool) ? "send" : undefined;

/**
 * What a custom connection's call asks for, on a bot whose setting asks: a known treg action or its verb's send, share, delete or spend
 * (`verbWords`), a gateway's by the tool it runs. Undefined for every other name, a read's and an unknown one's alike, which
 * runs.
 */
export function customAsks(tool: string, input: unknown, treg = false): ToolAction | undefined {
  const known = treg ? tregAction(tool) : undefined;
  if (known) return known;
  if (namedReads(tool, input)) return undefined;
  const inner = called(tool, input);
  const innerAct = inner !== undefined ? verbWords(words(inner)) : "write";
  const act = innerAct !== "write" ? innerAct : verbWords(words(tool));
  return act === "write" ? undefined : act;
}

/**
 * The words one of which a non-treg custom connection's tool name holds whenever `customAsks` has a word on its call: a verb
 * that sends, shares, deletes or spends by itself, a thing a making verb sends, shares or pays, an order placed, and
 * a gateway's `tool`, whose call is the tool its input names. A name with none of them runs for certain, so whoever
 * must not slow such a call down (an agent's hook, node/lead_only.ts) looks no further than the name.
 */
export const CUSTOM_ASK_WORDS: readonly string[] = [
  ...new Set([...ENDS, ...WRITTEN, ...SHARED, ...PAID, "order", "tool", ...[...ACTS].filter((x) => guessWords([x]) !== "write")]),
].sort();

/**
 * The hub's answer to a permission prompt for `toolName` with `input`, given the session's MCP servers. Undefined for
 * anything but a configured or the person's own MCP server's tool. `asks`: the bot's "Ask me before it acts" is Always
 * or When unsure. Known treg actions then ask even on an integration that lists them as reads. On Never an
 * integration keeps its usual policy and a custom connection runs without asking (D2044).
 */
export function verdict(toolName: string, input: unknown, servers: (AskingServer & { transport?: McpServer["transport"]; oauth?: Pick<McpOauth, "account"> })[], asks = false): Verdict | undefined {
  const parts = split(toolName, servers);
  if (!parts) return undefined;
  const [serverName, tool] = parts;
  if (serverName.toLowerCase() === FLEETD_SERVER) return undefined;
  const server = servers.find((s) => s.name === serverName);
  if (server?.provider !== undefined) return providedVerdict(serverName, tool, input, server.oauth?.account);
  const known = asks && server && isTreg(server) ? tregAction(tool) : undefined;
  if (known) return asked(serverName, tool, known, input, pretty(input));
  if (isCustom(server)) {
    const act = asks ? customAsks(tool, input) : undefined;
    return act === undefined ? { allow: true } : asked(serverName, tool, act, input, pretty(input));
  }
  const outcome = evalRule(readsOf(server), tool, input);
  const r = outcome.rule;
  if ("read" in r) return { allow: true };
  if ("blocked" in r) return { block: WHY[r.blocked] };
  if (outcome.credChecked && outcome.hasCred) return { block: WHY.credential };
  const prettyText = pretty(input);
  if (!outcome.credChecked && holdsCredentialWithText(input, prettyText)) return { block: WHY.credential };
  if (prettyText.length > PREVIEW_INPUT_MAX) return { block: TOO_LARGE };
  const p = previewWithText(serverName, tool, r.ask, prettyText);
  return p ? { ask: p } : { block: "Blocked by fleetd: this tool's name can't be shown on an approval card." };
}

/** An asking call's card, or why it gets none: a credential in what it sends, or more than a card shows. */
function asked(server: string, tool: string, action: ToolAction, input: unknown, text: string): Verdict {
  if (holdsCredentialWithText(input, text)) return { block: WHY.credential };
  if (text.length > PREVIEW_INPUT_MAX) return { block: TOO_LARGE };
  const p = previewWithText(server, tool, action, text);
  return p ? { ask: p } : { block: "Blocked by fleetd: this tool's name can't be shown on an approval card." };
}

/** A call of a connection with fleetd's own fixed tools: each says itself what it does, so no name is guessed at. Its
 * card says which account it is made as. */
function providedVerdict(server: string, tool: string, input: unknown, account?: string): Verdict {
  const action = googleAction(tool, input);
  if (action === undefined) return { block: "Blocked by fleetd: this connection has no such tool." };
  if (!googleAsks(action)) return { allow: true };
  const said = asked(server, tool, action, input, pretty(input));
  if (!("ask" in said) || !account) return said;
  return { ask: { ...said.ask, account, title: clipUtf16(`Use ${tool} as ${account}`.replace(/\s+/g, " "), 200) } };
}

/** Characters that `JSON.stringify` escapes, so their raw string form differs from how they appear in JSON text. */
const JSON_ESCAPED = /["\\\x00-\x1f]/;

function hasEscapedSecretString(v: unknown): boolean {
  if (typeof v === "string") return JSON_ESCAPED.test(v) && redact(v) !== v;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) if (hasEscapedSecretString(v[i])) return true;
    return false;
  }
  if (v !== null && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      if (hasEscapedSecretString(obj[keys[i] as string])) return true;
    }
  }
  return false;
}

/** Whether any part of `input` looks like a credential: the whole of it, and each string in it on its own. */
function holdsCredentialWithText(input: unknown, jsonText: string): boolean {
  if (redact(jsonText) !== jsonText) return true;
  // Unescaped strings appear verbatim inside `"..."` in `jsonText` (which already checked them); only JSON-escaped
  // strings (quotes, backslashes, newlines, control chars) can match `redact(s)` without matching `jsonText`.
  return hasEscapedSecretString(input);
}

/**
 * What a session's claude gets at launch: the read tools in `--allowedTools`, refused ones in `--disallowedTools`.
 * A custom connection is allowed whole, so none of its calls reaches the workspace, unless the bot's setting `asks`
 * (Every send or When unsure): then it gets no rule, and each call is answered by `verdict` as it is made.
 */
export function launchRules(servers: McpServer[], asks = false): { allowed: string[]; disallowed: string[] } {
  const out = { allowed: [] as string[], disallowed: [] as string[] };
  for (const s of servers) {
    if (!s.enabled || !s.roles.lead) continue;
    if (s.provider !== undefined) {
      for (const t of GOOGLE_TOOLS) if (googlePolicy(t.name) === "read") out.allowed.push(`mcp__${s.name}__${t.name}`);
      continue;
    }
    if (!s.integration) {
      if (!asks) out.allowed.push(`mcp__${s.name}`);
      continue;
    }
    for (const tool of readsOf(s)) {
      if (asks && tregAction(tool) && isTreg(s)) continue;
      if (neverNamed(tool)) out.disallowed.push(`mcp__${s.name}__${tool}`);
      else if (!cleared(tool)) out.allowed.push(`mcp__${s.name}__${tool}`);
    }
  }
  return out;
}

/**
 * A lead's connections as its launch names them (`SessionLaunch.asking`) on a bot whose "Ask me before it acts" asks:
 * every one it has, with what its calls are judged by. Its claude is told to ask for each one's every tool
 * (`askRules`), above whatever allows it, so no settings file in a folder lets a send through unasked (D2066); and the
 * lead's own computer answers what doesn't ask (`runsUnasked`). A bot on Never names none: its launch is as it was.
 */
export function leadAsking(servers: McpServer[]): AskingServer[] {
  const out: AskingServer[] = [];
  for (const s of servers) {
    if (!s.enabled || !s.roles.lead || s.name.toLowerCase() === FLEETD_SERVER) continue;
    out.push({ name: s.name, ...(isTreg(s) ? { treg: true as const } : {}), ...(s.provider !== undefined ? { provider: s.provider } : {}), ...(s.integration ? { integration: s.integration } : {}) });
  }
  return out;
}

/** claude's ask rules for a lead's connections (`leadAsking`): one for each, every tool of it. */
export const askRules = (asking: AskingServer[]): string[] => asking.map((s) => `mcp__${s.name}`);

/**
 * Whether a call a lead's claude asks for runs without its workspace being asked: one `verdict` allows, read off the
 * tool's name, and a gateway's off the tool its input names. `asking`: the lead's connections, as its launch named
 * them. This is the answer of the lead's own computer, given where the prompt arrives, so a read or a plain write
 * costs no trip to the workspace. Anything it can't tell is false, and goes to the approval step as every prompt did:
 * a tool of no connection it knows, an input it wasn't given or that is too large for a prompt to carry, and every
 * call `verdict` asks for or refuses.
 */
export function runsUnasked(toolName: string, input: unknown, asking: AskingServer[]): boolean {
  if (!toolName.startsWith("mcp__") || !asking.some((s) => toolName.startsWith(`mcp__${s.name}__`))) return false;
  if (input === undefined || (JSON.stringify(input)?.length ?? Infinity) > PENDING_INPUT_MAX) return false;
  const said = verdict(toolName, input, asking, true);
  return said !== undefined && "allow" in said;
}

function previewWithText(server: string, tool: string, act: ToolAction, inputText: string): ToolPreview | undefined {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(server) || !/^[A-Za-z0-9_.:/-]{1,128}$/.test(tool)) return undefined;
  const title = clipUtf16(`Use ${tool} on ${server}`.trim().replace(/\s+/g, " "), 200);
  return { server, tool, action: act, title, input: inputText };
}

/** The card for an asking call: its title, and the whole input it runs with. */
export function preview(server: string, tool: string, act: ToolAction, input: unknown): ToolPreview | undefined {
  return previewWithText(server, tool, act, pretty(input));
}
