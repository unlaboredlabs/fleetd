// How a git host says there is something it can't do: fleetd's own `Unsupported`. GitHub does everything that is asked
// here, so it never answers so.
import type { Unsupported } from "fleetd/hub/train/host_types";

export { UNSUPPORTED, type Unsupported } from "fleetd/hub/train/host_types";

const isUnsupported = (answer: unknown): answer is Unsupported => (answer as Unsupported | null | undefined)?.kind === "unsupported";

/**
 * `answer`, or the error of a call that failed when the host can't do `what` ("merge a commit into a branch"): its
 * caller holds, tries later or hands over as for any failure, and nothing merges or passes on it.
 */
export function supported<T>(answer: T, what: string): Exclude<T, Unsupported> {
  if (isUnsupported(answer)) throw new Error(`the repo's git host can't ${what}`);
  return answer as Exclude<T, Unsupported>;
}

/** `T` on a host that does all of it, GitHub: no method answers `Unsupported`. */
export type Full<T> = { [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<Exclude<R, Unsupported>> : T[K] };
