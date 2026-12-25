// The chat's lines that aren't messages (a memory line, a setup change, a skill saved, the night's tidy and cleanup):
// each shows folded, as a short centred label that says only what it is ("Remembered", "Repo added"), and opens to its
// content when pressed (SystemLine.tsx). A run of them with nothing between folds into one centred line of labels, one
// per kind ("Remembered · Repo added · 2 setup changes"), so they never stack into a column of labels. A text between
// this bot's lead and another's renders as a compact BotRelay row (BotRelay.tsx), never folded into a system run; texts
// back to back with the same bot, either way, fold into one line of their own ("3 messages with Shop", RelayGroup.tsx).
import type { ChatMessage } from "../../src/data/chat-contract";
import type { ChatItem as InlineItem } from "../../../shared/contracts";
import { approvalOutcome, secretOutcome } from "../inline/request";
import { proposal } from "../../../shared/proposal";
import { isBotRelay, type Row } from "./model";

export type SystemKind = "request" | "remembered" | "forgot" | "held" | "setup" | "skill" | "memory" | "kept";

export interface SystemLabel {
  readonly kind: SystemKind;
  /** What the line is, the label's words: "Remembered", "Repo added". */
  readonly label: string;
}

const SETUP_WORDS: Readonly<Record<string, string>> = {
  repo_added: "Repo added",
  repo_removed: "Repo removed",
  title: "Bot renamed",
  look: "Look changed",
  setup: "Setup changed",
  env: "Variables changed",
  archived: "Bot archived",
  vault_shared: "Vault shared",
};

/** A system message's label, or undefined for a line that stays as it is (a plain line, a card). */
export function eventLabel(m: ChatMessage | undefined): SystemLabel | undefined {
  if (m === undefined) return undefined;
  const r = m.remembered;
  if (r !== undefined) {
    if (r.hold === "waiting") return { kind: "held", label: "Waiting for an admin's OK" };
    if (r.forgotten === true) return { kind: "forgot", label: r.scope === "user" ? "Forgot for every bot" : "Forgot" };
    return { kind: "remembered", label: r.scope === "user" ? "Remembered for every bot" : "Remembered" };
  }
  if (m.setupChanged !== undefined) return { kind: "setup", label: SETUP_WORDS[m.setupChanged.kind] ?? "Setup changed" };
  if (m.skillSaved !== undefined)
    return { kind: "skill", label: m.skillSaved.installed !== undefined ? "Skill installed" : m.skillSaved.created ? "Skill saved" : "Skill updated" };
  if (m.memoryRefreshed !== undefined) return { kind: "memory", label: "Memory tidied" };
  if (m.worktreesKept !== undefined) {
    const n = m.worktreesKept.items.length;
    return { kind: "kept", label: `Kept ${String(n)} working ${n === 1 ? "copy" : "copies"}` };
  }
  return undefined;
}

/** An answered request (a secret, a command), by how it went: "Secret saved", "Request withdrawn". Undefined while it waits. */
export function requestLabel(m: ChatMessage | undefined): SystemLabel | undefined {
  const item = (m as { readonly item?: InlineItem } | undefined)?.item;
  if (item === undefined) return undefined;
  // A proposed bot's card stays a card once answered: it becomes the bot (BotCard.tsx).
  if (item.kind === "command_approval" && item.permission?.preview !== undefined && proposal(item.permission.preview) !== undefined) return undefined;
  // Neither does one a person answered on a workspace of several fold: its own line says who, and to what.
  if (item.kind === "command_approval" && item.byPerson !== undefined) return undefined;
  const outcome = item.kind === "secret_request" ? secretOutcome(item) : approvalOutcome(item);
  return outcome === undefined ? undefined : { kind: "request", label: outcome.text };
}

/** The name a request's row keeps what the person did to it under (inline/local.ts), after its hub's. */
export function localIdOf(row: Row): string | undefined {
  const item = row.kind === "inline" ? (row.item.message as { readonly item?: InlineItem } | undefined)?.item : undefined;
  if (item === undefined) return undefined;
  return item.kind === "command_approval" && item.taskGated !== undefined ? `${item.requestId}/${item.taskGated.confirmationId}` : item.requestId;
}

/** A row's label, when it is a line that folds. */
export function systemLabelOf(row: Row): SystemLabel | undefined {
  if (row.kind === "inline") return requestLabel(row.item.message);
  if (row.kind === "event") return eventLabel(row.item.message);
  return undefined;
}

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/** One part of a run's line, its lines of one kind: "2 requests answered", "Remembered 2 things", "2 setup changes". */
function partOf(kind: SystemKind, labels: readonly SystemLabel[]): string {
  const n = labels.length;
  if (n === 1) return labels[0]?.label ?? "";
  switch (kind) {
    case "request":
      return `${String(n)} requests answered`;
    case "remembered":
      return `Remembered ${String(n)} things`;
    case "forgot":
      return `Forgot ${String(n)} things`;
    case "held":
      return `${String(n)} waiting for an admin's OK`;
    case "setup":
      return plural(n, "setup change", "setup changes");
    case "skill":
      return plural(n, "skill saved", "skills saved");
    case "memory":
      return "Memory tidied";
    case "kept":
      return "Working copies kept";
  }
}

/** The other bot a lead-to-lead text is with, sent or received (FromLabel.tsx fromOf's name); undefined for any other row. */
export function relayWith(row: Row): string | undefined {
  if (row.kind !== "message" || !isBotRelay(row.item, row.history)) return undefined;
  const lead = row.item.message?.lead;
  return lead?.to ?? row.item.message?.by ?? "another bot";
}

/** A folded run's bot, when it is texts with one bot (and not lines that aren't messages). */
export function relayRun(row: Extract<Row, { kind: "fold" }>): string | undefined {
  const first = row.rows[0];
  return first === undefined ? undefined : relayWith(first);
}

/** What a row folds with: lines that aren't messages with each other, a bot's texts with that bot's next ones. */
const runOf = (row: Row): string | undefined => {
  if (systemLabelOf(row) !== undefined) return "system";
  const bot = relayWith(row);
  return bot === undefined ? undefined : `relay:${bot}`;
};

/**
 * The rows with each run of two or more folding lines as one fold row, keyed by its first line so it stays open as the
 * run grows: lines that aren't messages, and texts back to back with the same bot. Anything else between breaks a run,
 * as a row that `stays` what it was does: a card just answered.
 */
export function foldRuns(rows: readonly Row[], stays: (row: Row) => boolean = () => false): Row[] {
  const out: Row[] = [];
  let run: Row[] = [];
  let runKind: string | undefined;
  const flush = () => {
    const [first] = run;
    if (first === undefined) return;
    if (run.length === 1) out.push(first);
    else out.push({ kind: "fold", key: `fold:${first.key}`, rows: run });
    run = [];
  };
  for (const row of rows) {
    const kind = stays(row) ? undefined : runOf(row);
    if (kind !== runKind) flush();
    runKind = kind;
    if (kind === undefined) out.push(row);
    else run.push(row);
  }
  flush();
  return out;
}

/** A run's lines in parts: each stretch of one kind as one part with its own label. */
export function partsOf(rows: readonly Row[]): Array<{ readonly key: string; readonly label: string; readonly rows: readonly Row[] }> {
  const parts: Array<{ key: string; labels: SystemLabel[]; rows: Row[] }> = [];
  for (const row of rows) {
    const label = systemLabelOf(row);
    if (label === undefined) continue;
    const last = parts.at(-1);
    const first = last?.labels[0];
    if (last !== undefined && first?.kind === label.kind && label.kind !== "request") {
      last.labels.push(label);
      last.rows.push(row);
    } else parts.push({ key: row.key, labels: [label], rows: [row] });
  }
  return parts.map((p) => ({ key: p.key, label: partOf(p.labels[0]?.kind ?? "request", p.labels), rows: p.rows }));
}
