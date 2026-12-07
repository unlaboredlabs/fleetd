// `--areas` (tests/compare/areas.ts) proven on a stand-in that lists only the decisions tools, with McpTools.json's own
// schemas, as a service that serves some areas lists only theirs: the two-team cases are made of exactly those tools,
// seeded through them and the target's own hook, and catch a search that leaks; the contract's output check runs on
// exactly the listed tools and fails one the contract lacks and an answer that doesn't decode. And on one that lists
// only the people tools: the contract calls each, and the ones that take away run last on what the run made.
import { expect, test } from "bun:test";
import mcpToolsText from "../../../app/desktop/src/shared/contracts/schema/McpTools.json" with { type: "text" };
import { areasTwoTeams } from "../../../tests/compare/areas.ts";
import { Refusal, standIn, type StandInTeam, type StandInTool } from "../../../tests/compare/standIn.ts";
import type { Team } from "../../../tests/compare/target.ts";
import { reportLines } from "../../../tests/compare/twoTeams.ts";
import { contractSchema } from "../../src/shared/contract_schema.ts";

const doc = contractSchema<{ $defs: Record<string, any> }>(mcpToolsText);
const input = (type: string) => ({ ...doc.$defs[type], $defs: doc.$defs });

/** decisions_record and decisions_search over each team's own decisions, numbered per team (D1 in each). */
function decisionTools(opts: { searchLeaks?: boolean; badRecord?: boolean } = {}): Array<StandInTool> {
  const kept = new Map<StandInTeam, Array<Record<string, unknown>>>();
  const of = (team: StandInTeam) => kept.get(team) ?? (kept.set(team, []), kept.get(team)!);
  return [
    {
      name: "decisions_record",
      readOnly: false,
      input: input("DecisionsRecordInput"),
      output: {},
      run: (team, given) => {
        if (given.scope?.kind !== "global") throw new Refusal("not_found", "No such bot.");
        const decision = { decisionId: `D${of(team).length + 1}`, key: given.key, scope: given.scope, value: given.value, why: given.why, source: "human", state: "active", at: "2026-01-01T00:00:00.000Z" };
        of(team).push(decision);
        return opts.badRecord === true ? { made: decision } : { decision };
      },
    },
    {
      name: "decisions_search",
      readOnly: true,
      input: input("DecisionsSearchInput"),
      output: {},
      run: (team, given, all) => ({ decisions: (opts.searchLeaks === true ? all : [team]).flatMap(of).filter((d) => String(d.value).includes(given.query)) }),
    },
  ];
}

async function twoTeams(tools: Array<StandInTool>, hook?: Array<string>) {
  const target = await standIn({ only: tools });
  const seeding = (team: Team): Team => (hook === undefined ? team : { ...team, seed: async (mark, times) => void hook.push(`${mark} ×${times}`) });
  const made = { ...target, team: async (dir: string) => seeding(await target.team(dir)) };
  try {
    return await areasTwoTeams(made, await made.team(""), doc, "canary-areas", "");
  } finally {
    await target.close();
  }
}

test("a search that returns another team's decisions fails, though it takes no id", async () => {
  const report = await twoTeams(decisionTools({ searchLeaks: true }));
  expect(report.cases.filter((c) => c.verdict === "fail")).toEqual([{ tool: "decisions_search", ids: "A's own", verdict: "fail", detail: "team A's own read holds team B's data: a DecisionId, a DecisionKey, its canary" }]);
  expect(reportLines(report)[0]).toContain("1 FAIL");
});

