// What a person types to add an endpoint, read the same way in Settings › AI & models and in `fleetd init`: its
// address, a name for it, and a model's context size. Pure.

/** What a person types as an address: with its scheme, and no slash at its end. */
export const wholeAddress = (typed: string): string => {
  const bare = typed.trim().replace(/\/+$/u, "");
  return bare === "" || /^https?:\/\//iu.test(bare) ? bare : `https://${bare}`;
};

/** A name for an address until a person types one: its host, without the part that only says it is an API. */
export const nameFor = (typed: string): string => {
  try {
    return new URL(wholeAddress(typed)).hostname.replace(/^(?:api|www)\.(?=.+\..)/u, "");
  } catch {
    return "";
  }
};

/** The least context a model may have: under it a tool shortens a chat over and over, and each time costs. */
const LEAST = 32_000;
/** A context size as typed: a number, or why it can't be one. */
export const contextOf = (typed: string): { ok: true; tokens: number } | { ok: false; text: string } => {
  const n = Number(typed.replaceAll(/[\s,.]/gu, ""));
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, text: "Type a number" };
  return n < LEAST ? { ok: false, text: "At least 32,000" } : { ok: true, tokens: n };
};
