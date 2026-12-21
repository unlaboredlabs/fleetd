// The texts one message is rendered from (store.ts keeps the overrides and pins them): the shipped ones, or a
// session's pinned ones, each with its ref and scope.
import type { PromptScope, SessionPromptRef } from "../../shared/contracts.ts";
import { type Audience, ENTRIES, type RegistryEntry } from "./entry.ts";
import { refOf, render, type Vars } from "./render.ts";

/** One resolved text. */
export type Resolved = { ref: string; scope: PromptScope; text: string };

export const defaultOf = (e: RegistryEntry): Resolved => ({ ref: refOf(e.id, e.default), scope: "default", text: e.default });

/** The texts one message is rendered from: a session's pinned ones, or the current ones for a project. */
export class PromptSet {
  constructor(readonly entries: Map<string, Resolved>) {}

  /** The shipped texts. */
  static defaults(): PromptSet {
    return new PromptSet(new Map(ENTRIES.map((e) => [e.id, defaultOf(e)])));
  }

  get(id: string): Resolved {
    const r = this.entries.get(id);
    if (!r) throw new Error(`no prompt ${id} in the registry`);
    return r;
  }

  render(id: string, vars: Vars): string {
    return render(this.get(id).text, vars);
  }

  /** What a session of `audience` pins: every entry it may receive. */
  refs(audience: Audience): [SessionPromptRef, string][] {
    return ENTRIES.filter((e) => e.audience === audience || e.audience === "any").map(({ id }) => {
      const { ref, scope, text } = this.get(id);
      return [{ id, ref, scope }, text];
    });
  }
}

