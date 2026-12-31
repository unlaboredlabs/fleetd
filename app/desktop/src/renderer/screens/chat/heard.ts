// What a screen reader hears of the chat: each reply of the lead's once it is written, as "Lead: its first words",
// never the history the chat opens with or reads back, nor the Thinking row's clock. Pure, so it is unit-tested; the
// chat speaks it through a polite live region of its own (ChatScreen.tsx).
import { blockText } from "../../../shared/blockText";
import type { AskBlock, ChatPart } from "../../../shared/contracts";
import { CONNECT_LABELS, connectAsk } from "../../../shared/contracts/connectAsk";
import { changeLabel } from "../../../shared/gitHost";
import { plainText } from "../../../shared/plain";
import type { ChatItem } from "../../src/data/chat";

/** How much of a reply is read out: its start, enough to tell what it says; the rest is in the chat to go to. */
const HEARD_CHARS = 280;

const BLOCK_KINDS = new Set(["ask", "table", "checklist", "chart", "pr", "diff", "agent", "image", "clip", "file", "preview"]);

export interface Heard {
  /** The newest settled lead reply's id when the chat opened or last spoke: anything at or before it is history. */
  readonly last: string | undefined;
  /** What the live region says now; "" before anything new. */
  readonly words: string;
}

const newestReply = (items: readonly ChatItem[]): ChatItem | undefined =>
  items.findLast((i) => i.author === "lead" && i.kind === "message" && i.state === "sent" && i.text.trim() !== "");

function askWords(block: AskBlock): string {
  const question = typeof block.question === "string" ? block.question.replace(/\s+/gu, " ").trim() : "";
  const connect = connectAsk(block);
  const buttons =
    connect !== undefined
      ? [connect.connect === "github" && connect.repo !== undefined ? "Choose repositories" : `Connect ${CONNECT_LABELS[connect.connect]}`, "Dismiss"]
      : Array.isArray(block.options) && block.options.length > 0
        ? [...block.options.filter((o): o is string => typeof o === "string" && o.trim() !== ""), "Dismiss"]
        : ["Approve", "Deny", "Dismiss"];
  return question ? `${question} (${buttons.join(", ")})` : buttons.join(", ");
}

function blockWords(block: Record<string, unknown>): string {
  switch (block.kind) {
    case "ask":
      return askWords(block as unknown as AskBlock);
    case "table":
    case "checklist":
    case "chart":
      return blockText(JSON.stringify(block)) ?? "";
    case "pr":
      return typeof block.repo === "string" && typeof block.number === "number" ? `${block.repo} ${changeLabel(block.number)}` : "";
    case "image":
    case "clip":
    case "file":
      return typeof block.caption === "string" ? block.caption : "";
    case "diff":
    case "agent":
    case "preview":
      return typeof block.title === "string" ? block.title : "";
    default:
      return "";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Replaces `fleetd-block` fences (and promoted `json`/untagged block fences) with spoken words so no card is read as JSON. */
function stripBlockFences(markdown: string): string {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return markdown;
  const lines = markdown.split(/\r?\n/u);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(line);
    if (!open) {
      out.push(line);
      continue;
    }
    const fence = open[1] ?? "";
    const mark = fence[0] ?? "`";
    const info = (open[2] ?? "").trim().toLowerCase();
    const closeRe = new RegExp(`^ {0,3}${mark}{${fence.length},}[ \\t]*$`, "u");
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (closeRe.test(lines[j] ?? "")) {
        end = j;
        break;
      }
    }
    const body = lines.slice(i + 1, end).join("\n");
    if (info === "fleetd-block") {
      try {
        const parsed: unknown = JSON.parse(body);
        if (isRecord(parsed)) {
          const words = blockWords(parsed);
          if (words) out.push(words);
        }
      } catch {
        // Malformed block fence: omit rather than speaking raw JSON.
      }
      i = end;
      continue;
    }
    if (info === "" || info === "json") {
      try {
        const parsed: unknown = JSON.parse(body);
        if (isRecord(parsed) && parsed.v === 1 && typeof parsed.kind === "string" && BLOCK_KINDS.has(parsed.kind)) {
          const words = blockWords(parsed);
          if (words) out.push(words);
          i = end;
          continue;
        }
      } catch {
        // Ordinary code fence, not a block.
      }
    }
    for (let j = i; j <= Math.min(end, lines.length - 1); j += 1) out.push(lines[j] ?? "");
    i = end;
  }
  return out.join("\n");
}

/** The words of a reply as heard: "Lead: " and its plain words, cut at a word near `HEARD_CHARS`. */
export const heardWords = (text: string, parts?: readonly ChatPart[]): string => {
  const spoken =
    parts && parts.length > 0
      ? parts
          .map((p) => (p.block ? blockWords(p.block as unknown as Record<string, unknown>) : plainText(stripBlockFences(text.slice(p.start, p.end)))))
          .filter((s) => s.trim() !== "")
          .join(" ")
      : plainText(stripBlockFences(text));
  const plain = spoken.replace(/\s+/gu, " ").trim();
  if (plain === "") return "";
  if (plain.length <= HEARD_CHARS) return `Lead: ${plain}`;
  const cut = plain.slice(0, HEARD_CHARS);
  const space = cut.lastIndexOf(" ");
  return `Lead: ${(space > HEARD_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/**
 * The next Heard from the chat's items. `live`: the view is current (not a held or read-back one). The first call,
 * and any while not live, only notes the newest reply, so opening a chat or reconnecting says nothing.
 */
export function nextHeard(prev: Heard | undefined, items: readonly ChatItem[] | undefined, live: boolean): Heard {
  const reply = items === undefined ? undefined : newestReply(items);
  if (prev === undefined || !live || items === undefined) {
    const last = reply?.id ?? prev?.last;
    return prev !== undefined && prev.last === last ? prev : { last, words: prev?.words ?? "" };
  }
  if (reply === undefined || reply.id === prev.last) return prev;
  // Only a reply after the one noted: an older page loading above holds none newer than it.
  const at = items.findIndex((i) => i.id === prev.last);
  const after = prev.last === undefined || at === -1 || items.findIndex((i) => i.id === reply.id) > at;
  return after ? { last: reply.id, words: heardWords(reply.text, reply.message?.parts) } : prev;
}
