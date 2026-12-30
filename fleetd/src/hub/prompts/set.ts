// The texts one message is rendered from (store.ts keeps the overrides and pins them): the shipped ones, or a
// session's pinned ones, each with its ref and scope.
import type { GitTools } from "../../shared/git_agent.ts";
import { gitInstructions } from "./git.ts";
import type { PromptScope, SessionPromptRef } from "../../shared/contracts.ts";
import { type Audience, ENTRIES, type RegistryEntry } from "./entry.ts";
import { refOf, render, type Vars } from "./render.ts";

/** One resolved text. */
export type Resolved = { ref: string; scope: PromptScope; text: string };

const DEFAULT_MAP = new Map<string, Resolved>(
  ENTRIES.map((e) => [e.id, { ref: refOf(e.id, e.default), scope: "default" as const, text: e.default }]),
);

const AUDIENCE_IDS: Record<Audience, readonly string[]> = {
  lead: ENTRIES.filter((e) => e.audience === "lead" || e.audience === "any").map((e) => e.id),
  task: ENTRIES.filter((e) => e.audience === "task" || e.audience === "any").map((e) => e.id),
  any: ENTRIES.filter((e) => e.audience === "any").map((e) => e.id),
  none: ENTRIES.filter((e) => e.audience === "none" || e.audience === "any").map((e) => e.id),
};

export function defaultOf(e: RegistryEntry): Resolved {
  const cached = DEFAULT_MAP.get(e.id);
  if (cached && cached.text === e.default) return cached;
  return { ref: refOf(e.id, e.default), scope: "default", text: e.default };
}

/** Precomputed shipped defaults keyed by prompt id (treat values as immutable). */
export const defaultEntries = (): ReadonlyMap<string, Resolved> => DEFAULT_MAP;

/** The texts one message is rendered from: a session's pinned ones, or the current ones for a project. */
export class PromptSet {
  constructor(readonly entries: Map<string, Resolved>) {}

  /** The shipped texts. */
  static defaults(): PromptSet {
    return new PromptSet(new Map(DEFAULT_MAP));
  }

  get(id: string): Resolved {
    const r = this.entries.get(id);
    if (!r) throw new Error(`no prompt ${id} in the registry`);
    return r;
  }

  render(id: string, vars: Vars, git?: GitTools | "fleetd"): string {
    const text = this.get(id).text;
    return render(git ? gitInstructions(text, git) : text, vars);
  }

  /** What a session of `audience` pins: every entry it may receive. */
  refs(audience: Audience): [SessionPromptRef, string][] {
    return AUDIENCE_IDS[audience].map((id) => {
      const { ref, scope, text } = this.get(id);
      return [{ id, ref, scope }, text];
    });
  }
}

