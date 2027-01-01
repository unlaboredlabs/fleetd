// What fleetd says in a bot's chat the moment a change becomes a person's to merge, as the lead's message with the PR's
// card, whose button merges it. Pure: fleetd cloud posts the same words.
import { block, BLOCK_FENCE } from "../chat/parts.ts";
import { asksQuestion, MERGE_READY_SOURCE } from "../chat/rules.ts";
import type { Change } from "../../shared/contracts.ts";
import { plainWords } from "./plain_words.ts";
import { clip } from "./text.ts";

/** One such message per change: a rebase keeps its patch, new work gets a new one. */
export const readySource = (c: Change): string => `${MERGE_READY_SOURCE}${c.changeId}:${c.patchId ?? ""}`;

/** A PR's title as plain words: Markdown in it would style the message, and a line of its own could read as a question. */
const plainTitle = (title: string) => clip(title.replace(/[`*<>[\]\\]/g, "").replace(/\s+/g, " ").trim(), 120);

/**
 * What is different once it is merged, in its writer's words from the description's `body`, then the change's name and
 * its card; with no such words, the name opens it. `checked`: checks ran on it and passed; without, its repo has none,
 * and nothing is said of any.
 */
export function readyText(repo: string, number: number, title: string, checked = true, body?: string | null): string {
  const different = plainWords(body);
  const opening = different === undefined || asksQuestion(different) ? "" : `${different}\n\n`;
  const words = plainTitle(title);
  const card = (more: object) => JSON.stringify({ v: 1, kind: "pr", repo, number, ...more });
  const titled = card({ title: words });
  // A title the card can't hold (a link in it) is left out: the card reads the PR's own.
  const json = words !== "" && block(titled).block !== undefined ? titled : card({});
  return `${opening}${words === "" ? "Your change" : `“${words}”`} is ready to merge: it passed review${checked ? " and its checks" : ""}.\n\n\`\`\`${BLOCK_FENCE}\n${json}\n\`\`\``;
}
