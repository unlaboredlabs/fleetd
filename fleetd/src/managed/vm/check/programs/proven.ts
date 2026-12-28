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

/** The web door's tests: listed for every program until the door is built and they run. */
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
  claude: { version: "2.1.358", missing: [NOT_RUN, ...WEB_DOOR] },
  codex: { version: "0.180.0", missing: WEB_DOOR },
};

/** What the check says of `program` at `version`. Undefined: it has no row, so it can't be switched on. */
export function provenFor(program: string, version: string): { proven: boolean; missing: string[] } | undefined {
  const row = (PROVEN as Record<string, Proof | undefined>)[program];
  return row?.version === version ? { proven: !row.missing.length, missing: row.missing } : undefined;
}
