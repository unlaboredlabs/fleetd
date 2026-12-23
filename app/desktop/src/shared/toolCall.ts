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

const plain = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);

/** A value in a few words: itself, a list's items, or the names of the things in it. */
const words = (v: unknown): string | undefined => {
  if (!Array.isArray(v)) return plain(v);
  const items = v.map((x: unknown) => plain(x) ?? (typeof x === "object" && x !== null ? plain((x as Record<string, unknown>)["name"]) ?? plain((x as Record<string, unknown>)["path"]) : undefined));
  return items.length > 0 && items.every((x) => x !== undefined) ? items.join(", ") : undefined;
};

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
    const said = words(value);
    const word = Object.hasOwn(TO, key) ? TO[key] : undefined;
    if (said === undefined || said.length > 120 || said.includes("\n")) more += 1;
    else if (word !== undefined) to.push({ word, values: Array.isArray(value) ? value.map((x) => String(x)) : [said] });
    else if (rest.length < REST) rest.push({ name: key, value: said });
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

/** A final click on a site (`confirm_step`): the site and the button, read from what it runs with. */
export const confirmStep = (p: ToolPreview): { readonly site: string; readonly button: string } => {
  try {
    const input = JSON.parse(p.input) as { site?: unknown; button?: unknown };
    return { site: typeof input.site === "string" ? input.site : "", button: typeof input.button === "string" ? input.button : "" };
  } catch {
    return { site: "", button: p.title };
  }
};

/** A blocked action's buttons: the checker refused it, and the person may still let it run once. */
export const blockedWords = { yes: "Approve anyway", no: "Keep it blocked" } as const;
