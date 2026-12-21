// A registry entry and its derived parts.
import type { Enforcement, Placeholder, PromptGroup, PromptKind, SafetyRule } from "../../shared/contracts.ts";
import { ENTRIES } from "./registry.ts";

/** Which sessions pin an entry at their start; `none`: one-shot prompts. */
export type Audience = "lead" | "task" | "any" | "none";

export type RegistryEntry = {
  id: string;
  title: string;
  kind: PromptKind;
  group: PromptGroup;
  audience: Audience;
  sentWhen: string;
  default: string;
  /** `name=description; …`, a `!` after the name marks it required. */
  placeholders: string;
  rules: { id: string; label: string; needle: string; enforced: Enforcement }[];
};

const ENTRY_BY_ID = new Map<string, RegistryEntry>(ENTRIES.map((e) => [e.id, e]));
const PLACEHOLDERS_CACHE = new WeakMap<RegistryEntry, readonly Placeholder[]>();
const BUDGET_CACHE = new WeakMap<RegistryEntry, number>();

/** Exact Unicode code-point count (same as `[...text].length`), without allocating an array. */
export function codePointLength(text: string): number {
  if (!/[\uD800-\uDFFF]/.test(text)) return text.length;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const n = text.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export const perProject = (e: RegistryEntry) => e.kind !== "oneshot";

export function placeholdersOfCached(e: RegistryEntry): readonly Placeholder[] {
  let cached = PLACEHOLDERS_CACHE.get(e);
  if (cached) return cached;
  cached = e.placeholders.split(";").flatMap((p) => {
    const trimmed = p.trim();
    const at = trimmed.indexOf("=");
    if (at < 0) return [];
    const name = trimmed.slice(0, at);
    return [{ name: name.replace(/!+$/, ""), required: name.endsWith("!"), description: trimmed.slice(at + 1).trim() }];
  });
  PLACEHOLDERS_CACHE.set(e, cached);
  return cached;
}

export function placeholdersOf(e: RegistryEntry): Placeholder[] {
  return placeholdersOfCached(e).map((p) => ({ ...p }));
}

export const safetyRules = (e: RegistryEntry): SafetyRule[] =>
  e.rules.map((r) => ({ id: r.id, label: r.label, needle: r.needle, enforced: r.enforced }));

/** Past this many characters an edit gets a `too_long` warning. */
export function budget(e: RegistryEntry): number {
  let cached = BUDGET_CACHE.get(e);
  if (cached === undefined) {
    cached = codePointLength(e.default) * 3 + 500;
    BUDGET_CACHE.set(e, cached);
  }
  return cached;
}

export function getEntry(id: string): RegistryEntry | undefined {
  return ENTRY_BY_ID.get(id);
}

/** The entry, for ids the code names. */
export function entry(id: string): RegistryEntry {
  const e = getEntry(id);
  if (!e) throw new Error(`no prompt ${id} in the registry`);
  return e;
}

export { ENTRIES };
