/** A reminder in tool results only when the person has a card to answer. */
export const CARD_REPLY = "The card is the ask. Start a bubble about answering it with [reply:card].";

/** Opening marks the hub reads when it gets the whole reply. */
const marker = /\[(?:(?:closes )?m[1-9][0-9]*|reply:ask|reply:info|reply:card)\]/;
export const MARKERS = new RegExp(String.raw`^\s*(?:,\s*)?(?:${marker.source}[ \t]*,?\s*)+`, "u");

const lineMarkers = new RegExp(String.raw`^([ \t]*)(?:${marker.source}[ \t]*,?[ \t]*)+`, "gmu");

/** What can be shown so far. Hold a possible mark at the start of the last line until the next chunk settles it. */
export function streamWords(text: string): string {
  const words = text.replace(lineMarkers, "$1");
  const last = words.slice(words.lastIndexOf("\n") + 1).trimStart();
  if (!last.startsWith("[")) return words;
  const partial = ["[reply:ask]", "[reply:info]", "[reply:card]", "[closes m"].some((mark) => mark.startsWith(last)) ||
    /^\[(?:closes )?m(?:[1-9][0-9]*)?$/.test(last);
  return partial ? words.slice(0, -last.length) : words;
}
