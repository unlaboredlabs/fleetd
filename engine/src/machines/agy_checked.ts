// What each machine's node last said to antigravity_status (./antigravity.ts), kept by each instance for a minute, and
// what machine_antigravity_login said of it (./join.ts), so the apps see a sign-in at once.
import { perInstance, type Service } from "../area.ts";

/** How long a machine's answer is kept. */
export const CHECKED_MS = 60_000;

export type Seen = { at: number; signedIn?: string };
export const checked = perInstance(() => new Map<string, Seen>());
export const keyOf = (team: string, m: string) => `${team}\u0000${m}`;

/** What a machine_antigravity_login said of a machine, kept as its check. */
export function signedIn(service: Service, team: string, m: string, plan: string): void {
  checked(service).set(keyOf(team, m), { at: service.clock.now(), signedIn: plan });
}
