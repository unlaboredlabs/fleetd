// The chat's lines that aren't messages (a memory line, a setup change, a skill saved, the night's tidy and cleanup, a
// text between this bot's lead and another's): each shows folded, as a short centred label that says only what it is
// ("Remembered", "Text from Tern"), and opens to its content when pressed (SystemLine.tsx). A run of them with nothing
// between folds into one centred line of labels, one per kind ("Remembered · Repo added · 3 texts with Tern"), so they
// never stack into a column of labels.
import type { ChatMessage } from "../../src/data/chat-contract";
import type { ChatItem as InlineItem } from "../../../shared/contracts";
import { approvalOutcome, secretOutcome } from "../inline/request";
import type { Row } from "./model";

export type SystemKind = "request" | "remembered" | "forgot" | "held" | "setup" | "skill" | "memory" | "kept" | "text";

export interface SystemLabel {
  readonly kind: SystemKind;
  /** What the line is, the label's words: "Remembered", "Text from Tern". */
  readonly label: string;
  /** A text's other bot: a run of texts with one bot says its name. */
  readonly bot?: string | undefined;
}

const SETUP_WORDS: Readonly<Record<string, string>> = {
  repo_added: "Repo added",
  repo_removed: "Repo removed",
  title: "Bot renamed",
  look: "Look changed",
  instructions: "Instructions changed",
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

/** A text between this bot's lead and another's, as its label says: "Sent to Tern" for one this lead sent, "Text from Tern" for one it got. */
export function textLabel(m: ChatMessage | undefined): SystemLabel | undefined {
  if (m?.lead === undefined) return undefined;
  const bot = m.lead.to ?? m.by ?? "another bot";
  return { kind: "text", label: m.lead.to !== undefined ? `Sent to ${bot}` : `Text from ${bot}`, bot };
}

/** An answered request (a secret, a command), by how it went: "Secret saved", "Request withdrawn". Undefined while it waits. */
export function requestLabel(m: ChatMessage | undefined): SystemLabel | undefined {
  const item = (m as { readonly item?: InlineItem } | undefined)?.item;
  if (item === undefined) return undefined;
  const outcome = item.kind === "secret_request" ? secretOutcome(item) : approvalOutcome(item);
  return outcome === undefined ? undefined : { kind: "request", label: outcome.text };
}

/** A row's label, when it is a line that folds. */
export function systemLabelOf(row: Row): SystemLabel | undefined {
  if (row.kind === "inline") return requestLabel(row.item.message);
  if (row.kind === "event") return eventLabel(row.item.message);
  if (row.kind === "message" && !row.history) return textLabel(row.item.message);
  return undefined;
}

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/** One part of a run's line, its lines of one kind: "3 texts with Tern", "Remembered 2 things", "2 setup changes". */
function partOf(kind: SystemKind, labels: readonly SystemLabel[]): string {
  const n = labels.length;
  if (n === 1) return labels[0]?.label ?? "";
  switch (kind) {
    case "request":
      return `${String(n)} requests answered`;
    case "text": {
      const bots = [...new Set(labels.map((l) => l.bot))];
      return bots.length === 1 ? `${String(n)} texts with ${bots[0] ?? "another bot"}` : `${String(n)} texts with other bots`;
    }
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

/** The rows with each run of two or more folding lines as one fold row, keyed by its first line so it stays open as the run grows. */
export function foldRuns(rows: readonly Row[]): Row[] {
  const out: Row[] = [];
  let run: Row[] = [];
  const flush = () => {
    const [first] = run;
    if (first === undefined) return;
    if (run.length === 1) out.push(first);
    else out.push({ kind: "fold", key: `fold:${first.key}`, rows: run });
    run = [];
  };
  for (const row of rows) {
    if (systemLabelOf(row) === undefined) {
      flush();
      out.push(row);
    } else run.push(row);
  }
  flush();
  return out;
}

/** A run's lines in parts: each stretch of one kind (and, for texts, one bot) as one part with its own label. */
export function partsOf(rows: readonly Row[]): Array<{ readonly key: string; readonly label: string; readonly rows: readonly Row[] }> {
  const parts: Array<{ key: string; labels: SystemLabel[]; rows: Row[] }> = [];
  for (const row of rows) {
    const label = systemLabelOf(row);
    if (label === undefined) continue;
    const last = parts.at(-1);
    const first = last?.labels[0];
    if (last !== undefined && first?.kind === label.kind && first.bot === label.bot && label.kind !== "request") {
      last.labels.push(label);
      last.rows.push(row);
    } else parts.push({ key: row.key, labels: [label], rows: [row] });
  }
  return parts.map((p) => ({ key: p.key, label: partOf(p.labels[0]?.kind ?? "text", p.labels), rows: p.rows }));
}
