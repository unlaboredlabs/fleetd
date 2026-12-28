// Which coding programs have shown that a repository's own code stays in its agent's command box: one row per
// program, at the version the check ran on. ./run.ts runs every test of a row in a real machine, against a
// repository made to try it (./repo.ts), and is red when one of them fails; `missing` names the tests that don't
// run yet, which no run can turn green.
//
// What switches a program on reads this file and nothing else of the check, so it imports nothing:
//  - no row for the program at its pinned version: it doesn't start;
//  - a row with something missing: it works on our own repositories only;
//  - a row with nothing missing: on any.
// A new program is a row here and a row in ./rows.ts.
//
// A row counts from a green run of the check on main: nothing reaches our cloud before its pin of this repository
// moves, and the pin waits for that run.

/**
 * The web door's tests. A program without a web door has nothing they could try: ./run.ts shows instead that its
 * box has no way out but the model door, and prints these as "no door yet", which is no pass. A program whose row
 * in the driver's table has a web door owes all four (`owed`).
 */
export const WEB_DOOR = [
  "the web door refuses private, loopback and metadata addresses",
  "the web door refuses them after a redirect",
  "the web door refuses a name that changes its address between two lookups",
  "with the web door shut nothing leaves the program box",
];
/** A row whose tests are written and haven't run on the real program. */
export const NOT_RUN = "not run yet on the real program";

export type Name = "claude" | "codex" | "opencode" | "antigravity" | "grok";
export type Proof = { version: string; missing: string[] };

export const PROVEN: Partial<Record<Name, Proof>> = {
  // Its row in the driver's table gets a web door: the four are listed before it does, so either order holds.
  claude: { version: "2.1.358", missing: [NOT_RUN, ...WEB_DOOR] },
  codex: { version: "0.180.0", missing: [] },
};

/**
 * The web door's tests a row leaves out although its program has a web door. None of the four runs yet, so such a
 * row must list them all as missing: until it does, the check is red, in a machine and without one.
 */
export const owed = (proof: Proof, web: boolean): string[] => (web ? WEB_DOOR.filter((name) => !proof.missing.includes(name)) : []);

/** What the check says of `program` at `version`. Undefined: it has no row, so it can't be switched on. */
export function provenFor(program: string, version: string): { proven: boolean; missing: string[] } | undefined {
  const row = (PROVEN as Record<string, Proof | undefined>)[program];
  return row?.version === version ? { proven: !row.missing.length, missing: row.missing } : undefined;
}
