// What a call to another connection's tool sends, read from the exact input it runs with: whom it goes to, its title
// and its text as such, and what else it carries by name. What isn't shown is counted, never left out in silence: the
// whole input is a click away on the card. And the words of its answers. The phone reads it too.
import type { ToolAction, ToolPreview } from "./contracts";

export interface CallView {
  readonly to: ReadonlyArray<{ readonly word: string; readonly values: readonly string[] }>;
  readonly title?: string;
  readonly text?: string;
  readonly rest: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  /** How many more it carries than are shown. */
  readonly more: number;
}

const TO: Readonly<Record<string, string>> = { to: "To", cc: "Cc", bcc: "Bcc", channel: "In" };
const TITLES = ["subject", "title", "name"];
const TEXTS = ["body", "text", "message", "content", "description", "comment"];
const REST = 4;
/** The most recipients shown by address; the rest are counted. */
const PEOPLE = 10;

const plain = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);

/** A person or a list given as `{name, email}`: always with the address it goes to, never a name alone. */
const person = (v: unknown): string | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const { name, email, address } = v as Record<string, unknown>;
  const at = plain(email) ?? plain(address);
  return at === undefined ? undefined : typeof name === "string" && name.trim() !== "" ? `${name} <${at}>` : at;
};

/** A value in a few words: itself, a list's items, or the names of the things in it. */
const words = (v: unknown): string | undefined => {
  if (!Array.isArray(v)) return plain(v) ?? person(v);
  const named = (x: unknown) => (typeof x !== "object" || x === null || "email" in x || "address" in x ? undefined : plain((x as Record<string, unknown>)["name"]) ?? plain((x as Record<string, unknown>)["path"]));
  const items = v.map((x: unknown) => plain(x) ?? person(x) ?? named(x));
  return items.length > 0 && items.every((x) => x !== undefined) ? items.join(", ") : undefined;
};

/** Short enough to stand on a line of the card. */
const fits = (said: string | undefined): said is string => said !== undefined && said.length <= 120 && !said.includes("\n");

/** A field's name as a tool has it: a sentence in its place is the bot's own words, and is counted instead. */
const isName = (key: string): boolean => key.length <= 30 && /^[\p{L}\d]+(?:[ _-][\p{L}\d]+){0,2}$/u.test(key);

export const readCall = (input: string): CallView => {
  let sent: unknown;
  try {
    sent = JSON.parse(input);
  } catch {
    sent = undefined;
  }
  if (typeof sent !== "object" || sent === null || Array.isArray(sent)) return { to: [], rest: [], more: 0 };
  const fields = Object.entries(sent as Record<string, unknown>);
  const first = (names: readonly string[]) => names.find((n) => fields.some(([k, v]) => k === n && typeof v === "string" && v.trim() !== ""));
  const text = first(TEXTS);
  // Nothing in it called a title: the first thing it names in words, a file or a campaign.
  const title = first(TITLES) ?? (text === undefined ? fields.find(([k, v]) => !Object.hasOwn(TO, k) && typeof v === "string" && /\p{L}+ \p{L}/u.test(v) && v.length <= 120)?.[0] : undefined);
  const to: { word: string; values: string[] }[] = [];
  const rest: { name: string; value: string }[] = [];
  let more = 0;
  for (const [key, value] of fields) {
    if (key === title || key === text) continue;
    const word = Object.hasOwn(TO, key) ? TO[key] : undefined;
    if (word !== undefined) {
      const all: readonly unknown[] = Array.isArray(value) ? value : [value];
      const values = all.map((x) => plain(x) ?? person(x)).filter(fits).slice(0, PEOPLE);
      if (values.length > 0) to.push({ word, values });
      more += values.length === 0 ? 1 : all.length - values.length;
      continue;
    }
    const said = words(value);
    if (fits(said) && isName(key) && rest.length < REST) rest.push({ name: key, value: said });
    else more += 1;
  }
  const at = (name: string | undefined) => (name === undefined ? undefined : ((sent as Record<string, unknown>)[name] as string));
  const [t, b] = [at(title), at(text)];
  return { to, ...(t === undefined ? {} : { title: t }), ...(b === undefined ? {} : { text: b }), rest, more };
};

/** The buttons, naming the act. */
export const answerWords = (action: ToolAction): { readonly yes: string; readonly no: string; readonly not: string } =>
  action === "send"
    ? { yes: "Send it", no: "Don't send", not: "Not sent" }
    : action === "share"
      ? { yes: "Share it", no: "Don't share", not: "Not shared" }
      : action === "delete"
        ? { yes: "Delete it", no: "Don't delete", not: "Not deleted" }
        : action === "spend"
          ? { yes: "Pay", no: "Don't pay", not: "Not paid" }
          : action === "confirm"
            ? { yes: "Click it", no: "Don't click", not: "Not clicked" }
            : { yes: "Do it", no: "Don't", not: "Not done" };

/** A final click on a site (`confirm_step`), read from what it runs with: the site, the button, and what the bot says it does. */
export const confirmStep = (p: ToolPreview): { readonly site: string; readonly button: string; readonly does: string } => {
  try {
    const input = JSON.parse(p.input) as Record<string, unknown>;
    const said = (name: string) => (typeof input[name] === "string" ? input[name] : "");
    return { site: said("site"), button: said("button"), does: said("does") };
  } catch {
    return { site: "", button: p.title, does: "" };
  }
};

/** A blocked action's buttons: the checker refused it, and the person may still let it run once. */
export const blockedWords = { yes: "Approve anyway", no: "Keep it blocked" } as const;
