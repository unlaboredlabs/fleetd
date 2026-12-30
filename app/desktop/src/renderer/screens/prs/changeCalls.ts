// Typed client calls for change actions (contract section 4) and small shared helpers for `can` and `ChangeWho`.
// All calls go through the app's data layer (`layer.call`), so live hubs and test mocks handle them identically.
import { useCallback } from "react";
import type { ChangeAct, ChangeComment, ChangeRecord, ChangeThread, ChangeWho, KnownChangeAct } from "../../../shared/contracts";
import type { CallOutcome } from "../../../shared/hub";
import { CallError } from "../../src/data/queries";
import { useDataLayer } from "../../src/data/react";
import { authorWords, type AuthorWordsOptions } from "./words";

export interface ChangeCallMap {
  pr_comment: {
    input: {
      repo: string;
      number: number;
      text: string;
      path?: string;
      line?: number;
      startLine?: number;
      side?: "old" | "new";
      replyTo?: string;
      clientRequestId?: string;
    };
    output: { ok?: boolean; id?: string; thread?: ChangeThread | string; comment?: ChangeComment; next?: string };
  };
  pr_thread_resolve: {
    input: { repo: string; number: number; thread: string; resolved: boolean };
    output: { ok?: boolean; thread?: ChangeThread; next?: string };
  };
  pr_hold: {
    input: { repo: string; number: number; hold: boolean; why?: string };
    output: { ok?: boolean };
  };
  pr_withdraw: {
    input: { repo: string; number: number; why?: string };
    output: { ok?: boolean };
  };
  pr_undo: {
    input: { repo: string; number: number };
    output: { repo: string; number: number };
  };
  pr_open_on_host: {
    input: { repo: string; number: number };
    output: { url: string };
  };
}

export type ChangeCallName = keyof ChangeCallMap;

/** True only when the server explicitly lists `act` in `can`. */
export const canAct = (can: readonly ChangeAct[] | undefined, act: KnownChangeAct): boolean =>
  can !== undefined && can.includes(act);

/** Plain name for a person, agent (its name, else its model's name), or host login. Never "A writer" or "A reviewer". */
export const whoWords = (who: ChangeWho | undefined, repo = "", opts?: AuthorWordsOptions): string => {
  if (who === undefined) return "Someone";
  if (who.person?.name !== undefined && who.person.name.trim() !== "") return who.person.name.trim();
  if (who.agent !== undefined) return authorWords(who.agent, repo, opts) ?? opts?.model?.trim() ?? "Agent";
  if (opts?.model !== undefined && opts.model.trim() !== "") return opts.model.trim();
  if (who.login !== undefined && who.login.trim() !== "") return who.login.trim();
  return "Someone";
};

const ROUTINE_ALLOWED_RULE =
  /^(?:merge train|automatic|auto|approved by \d+ reviewers?(?: and (?:all )?checks passed)?|all checks passed(?: and approved.*)?|reviews? and checks passed|passed review and checks)\.?$/iu;

/**
 * Words for the "Allowed by" fact row, only when it says something new beyond the Checks and Review rows above it:
 * a person let it land, or a rule was waived / specially matched. Returns undefined for routine review+checks rules.
 */
export const allowedByText = (allowedBy: ChangeRecord["allowedBy"] | undefined): string | undefined => {
  if (allowedBy === undefined) return undefined;
  const person = allowedBy.person?.name.trim() ?? "";
  const rule = (allowedBy.rule ?? "").trim();
  if (person !== "") {
    if (rule !== "" && !ROUTINE_ALLOWED_RULE.test(rule) && !rule.toLowerCase().includes(person.toLowerCase())) {
      return `${person} · ${rule}`;
    }
    return person;
  }
  if (rule === "" || ROUTINE_ALLOWED_RULE.test(rule)) return undefined;
  return rule;
};

/** Calls one of the change action tools through the data layer, throwing `CallError` on refusal. */
export function useChangeCall() {
  const layer = useDataLayer();
  return useCallback(
    async <K extends ChangeCallName>(tool: K, input: ChangeCallMap[K]["input"]): Promise<ChangeCallMap[K]["output"]> => {
      const raw = layer.call as unknown as (name: string, args: unknown) => Promise<CallOutcome>;
      const outcome = await raw(tool, input);
      if (!outcome.ok) throw new CallError(outcome.error);
      return outcome.output as ChangeCallMap[K]["output"];
    },
    [layer],
  );
}
