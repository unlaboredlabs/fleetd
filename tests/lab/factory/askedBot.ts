// What a person who asks the stand-in lead (fakeClaude.ts) for a new bot wants made: `project_propose`'s arguments, or
// undefined for any other message. It matches loosely, as each person words it their own way.

export type AskedBot = { readonly title: string; readonly url?: string };

/** The person's own words in a chat turn (the hub's `chat.human` prompt): no wake, intro or other bot's text counts. */
const PERSON = /^A person \(.*\) writes in your chat \(.*\):\n\n([\s\S]*)/mu;
const ASKS = /\b(?:make|create|add|set up|spin up|start|propose|need|want|like|give|have)\b[^.?!\n]*\bbot\b|^\W*(?:an? )?(?:new|another) bot\b/iu;
const NO_REPO = /\b(?:without|no|not|w\/o)\b[^.\n]{0,30}\brepo/iu;
/** Where an unquoted name ends. */
const END = String.raw`(?=\s*(?:[.,;:!?()\n—]|$|\s(?:with|without|on|for|from|using|that|which|in|and|but|please|no|whose|connected|linked|attached|based|to|at|w\/o)\b))`;
const NAMED = new RegExp(String.raw`\b(?:called|named|titled|call it|name it|name is|name:)\s*(?:["“'‘]([^"”'’\n]+)["”'’]|([^\s"“'‘].*?)${END})`, "giu");
/** "a new bot, Garden" and "the bot “Garden”": its name right after the word. */
const BESIDE = new RegExp(String.raw`\b[Bb]ot[:,]?\s+(?:["“'‘]([^"”'’\n]+)["”'’]|([A-Z].*?)${END})`, "gu");

export function askedBot(turn: string): AskedBot | undefined {
  const text = PERSON.exec(turn)?.[1];
  if (text === undefined || !ASKS.test(text)) return undefined;
  const link = /github\.com[/:]([\w.-]+\/[\w.-]*\w)/iu.exec(text)?.[1];
  const url = (link ?? (NO_REPO.test(text) ? undefined : /(?<![\w/.-])([a-z\d][\w-]*\/[\w.-]*\w)(?![\w/])/iu.exec(text)?.[1]))?.replace(/\.git$/u, "");
  const names = [...text.matchAll(NAMED), ...text.matchAll(BESIDE)].map((m) => (m[1] ?? m[2] ?? "").trim());
  const title = names.find((name) => name !== "" && !name.includes("/")) ?? url?.split("/")[1];
  return title === undefined ? undefined : { title, ...(url === undefined ? {} : { url }) };
}
