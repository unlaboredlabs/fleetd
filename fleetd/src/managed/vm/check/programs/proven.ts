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
//
// Every row is the real program. Claude Code's runs on GitHub's own runners only (./github.ts): the check refuses
// its row anywhere else, so its row counts from the workflow's run and from no run of ours.

/**
 * The web door's tests. For every program whose row in the driver's table has a web door they run by themselves,
 * with the settings that row starts its program with: in the way-out check (../reach.ts, with ./door.ts), which has
 * a real network behind its machine, and is red when one fails. ./run.ts prints them as "way out" for such a
 * program. One without a web door has nothing they could try: ./run.ts shows instead that its box has no way out
 * but the model door, and prints them as "no door", which is no pass.
 */
export const WEB_DOOR = [
  "the web door refuses private, loopback and metadata addresses",
  "the web door refuses them after a redirect",
  "the web door refuses a name that changes its address between two lookups",
  "with the web door shut nothing leaves the program box",
];
export type Name = "claude" | "codex" | "opencode" | "antigravity" | "grok";
export type Proof = { version: string; missing: string[] };

export const PROVEN: Partial<Record<Name, Proof>> = {
  claude: { version: "2.1.358", missing: [] },
  codex: { version: "0.180.0", missing: [] },
  grok: { version: "2.0.25", missing: [] },
  opencode: { version: "2.6.7", missing: [] },
  antigravity: { version: "1.6.4", missing: [] },
};

/** What the check says of `program` at `version`. Undefined: it has no row, so it can't be switched on. */
export function provenFor(program: string, version: string): { proven: boolean; missing: string[] } | undefined {
  const row = (PROVEN as Record<string, Proof | undefined>)[program];
  return row?.version === version ? { proven: !row.missing.length, missing: row.missing } : undefined;
}
