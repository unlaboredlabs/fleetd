// Endpoints in words and numbers (Settings › AI & models): what is wrong with one, a model's context and price, and
// which of its models a search finds. Pure; what the hub answers is data.ts's.
import type { AiConnection, AiConnectionModel, AiConnectionProblem, Effort } from "../../../../shared/contracts";
import { when } from "../../live/when";

/** The levels an endpoint's model can be given, lowest first. */
export const LEVELS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

const until = (p: AiConnectionProblem, now: number): string => (p.until !== undefined && Date.parse(p.until) > now ? ` until ${when(p.until, now)}` : "");

/** What is wrong, in the words a line's end has room for. */
export function problemShort(p: AiConnectionProblem | undefined, now: number): string | undefined {
  if (p === undefined) return undefined;
  if (p.kind === "key") return "Key refused";
  if (p.kind === "credit") return "No credit";
  if (p.kind === "limit") return `At its limit${until(p, now)}`;
  return p.kind === "unreachable" ? "No answer" : "Not working";
}

/** The same, as its own page says it. */
export function problemText(endpoint: Pick<AiConnection, "name">, p: AiConnectionProblem, now: number): string {
  if (p.kind === "key") return `${endpoint.name} refuses the key`;
  if (p.kind === "credit") return `${endpoint.name} has no credit left`;
  if (p.kind === "limit") return `${endpoint.name} is at its limit${until(p, now)}`;
  return p.kind === "unreachable" ? `No answer since ${when(p.since, now)}` : p.text;
}

/** What a person types as an address: with its scheme, and no slash at its end. */
export const wholeAddress = (typed: string): string => {
  const bare = typed.trim().replace(/\/+$/u, "");
  return bare === "" || /^https?:\/\//iu.test(bare) ? bare : `https://${bare}`;
};

/** The host an endpoint moves to when the typed address is another one's: its saved key goes only where it was typed for. */
export const movedTo = (saved: string, typed: string): string | undefined => {
  try {
    const [was, now] = [new URL(saved), new URL(wholeAddress(typed))];
    return was.origin === now.origin ? undefined : now.host;
  } catch {
    return undefined;
  }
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

/** "128K", "1M": as providers say it, in thousands of 1,000 or of 1,024. */
export const tokens = (n: number): string => {
  if (n >= 1e6) return `${String(Math.round(n / 1e5) / 10)}M`;
  return `${String(Math.round(n / (n % 1000 === 0 ? 1000 : 1024)))}K`;
};

const dollars = (n: number): string => `$${n.toFixed(n > 0 && n < 0.1 ? 3 : 2)}`;
/** A price for a million tokens; "No price" where the endpoint publishes none. */
export const priceWords = ({ price, priceVaries }: Pick<AiConnectionModel, "price" | "priceVaries">): string => {
  if (price === undefined) return priceVaries === true ? "Varies" : "No price";
  return price.input === 0 && price.output === 0 ? "Free" : `${dollars(price.input)} in, ${dollars(price.output)} out`;
};

/** Every word typed is in the model's name, ID or maker. */
export const finds = (m: AiConnectionModel, words: readonly string[]): boolean => {
  const hay = `${m.name} ${m.id} ${m.maker ?? ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};
export const wordsOf = (query: string): string[] => query.toLowerCase().split(/\s+/u).filter((w) => w !== "");
/** A list this short needs no headings: one over each row or two would only make it long. */
export const FEW = 12;
/** A list of an endpoint's models in the order it reads best: a short one by name, a long one by maker, then name. */
export function inOrder<T>(list: readonly T[], of: (x: T) => { name: string; maker?: string | undefined }): { list: T[]; headed: boolean } {
  const headed = list.length > FEW;
  const byName = (a: T, b: T) => of(a).name.localeCompare(of(b).name, undefined, { numeric: true });
  return { headed, list: list.toSorted((a, b) => (headed ? (of(a).maker ?? "").localeCompare(of(b).maker ?? "") : 0) || byName(a, b)) };
}

/** What a search found, with the model whose whole ID was typed on top: a long list is cut, and it must never be cut off. */
export function exactFirst<T extends { id: string }>(list: readonly T[], typed: string): T[] {
  const far = ({ id }: T) => (id === typed ? 0 : id.toLowerCase() === typed.toLowerCase() ? 1 : 2);
  return list.toSorted((a, b) => far(a) - far(b));
}

/** Whether two sets of levels are the same. */
export const sameLevels = (a: readonly Effort[], b: readonly Effort[]): boolean => a.length === b.length && a.every((x) => b.includes(x));
