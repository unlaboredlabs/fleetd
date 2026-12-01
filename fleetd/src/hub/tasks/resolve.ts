// The profile a task runs on.
import type { TaskKind } from "../../shared/contracts.ts";

/**
 * The spawn's profile, the hub's default when it names none: `allowed` is what the project allows, the default first.
 * A review task runs on the default, unless the review gate put it on another (`reviewOn`, a review panel's second
 * opinion, which the gate checked is one of the workspace's): a lead's `profile` on a review is not taken. A profile
 * the project doesn't allow is refused, naming the ones it does. Throws the refusal's words.
 */
export function resolveProfile(spawn: string | undefined, kind: TaskKind, allowed: string[], reviewOn?: string): string {
  const fallback = allowed[0];
  if (fallback === undefined) throw new Error("the workspace's profiles were not read");
  if (kind === "review") return reviewOn ?? fallback;
  if (spawn === undefined) return fallback;
  if (allowed.includes(spawn)) return spawn;
  throw new Error(`this bot doesn't allow profile ${spawn}; it allows ${allowed.join(", ")}`);
}
