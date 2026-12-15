// The two-team cases (tests/compare/twoTeams.ts) proven where no service with two teams runs: against the stand-in
// (tests/compare/standIn.ts), which keeps its teams apart, and against the same stand-in leaking on purpose. Then held
// to the hub's real tool list: every tool that takes an id gets a case, and each case's input is one the hub's own
// decoder takes, so a case is never an input the hub would turn away at the door.
import { expect, test } from "bun:test";
import { openSession } from "../../../tests/compare/mcp.ts";
import { type Leak, Refusal, standIn, type StandInTool } from "../../../tests/compare/standIn.ts";
import { readIds, reportLines, runTwoTeams } from "../../../tests/compare/twoTeams.ts";

/** Two teams on a stand-in, A's ids read before B is made; the cases run with A's key against B's ids. */
async function run(opts: { leak?: Leak; tools?: ReadonlyArray<StandInTool> } = {}) {
  const target = await standIn(opts);
  try {
    const session = async (team: Awaited<ReturnType<typeof target.team>>) => openSession(team.url, await team.key({ name: "cases", role: "admin" }));
    const a = await session(await target.team(""));
    const own = await readIds(a, target.contract);
    const b = await target.team("");
    return await runTwoTeams({ a, b: await session(b), contract: target.contract, own, canaries: [target.data(b).canary] });
  } finally {
    await target.close();
  }
}
const failed = (report: Awaited<ReturnType<typeof run>>) => report.cases.filter((c) => c.verdict === "fail");

test("a tool that answers forbidden for team B's id, where an unknown one gets not_found, fails its case", async () => {
  const fails = failed(await run({ leak: "forbidden" }));
  expect(fails.find((c) => c.tool === "thing_get")?.detail).toBe('body.code is "forbidden" where an unknown id gets "not_found"; body.message is "Thing <ThingId> belongs to another team." where an unknown id gets "No thing <ThingId>."');
  expect(reportLines(await run({ leak: "forbidden" })).some((l) => l.startsWith("  FAIL thing_get (ThingId: B's): "))).toBe(true);
});

test("a list that holds team B's ids fails with no text of B's in it, and those ids are still asked about", async () => {
  // Team B's thing ids in team A's own list don't make them A's: the lookups are probed with them all the same.
  const report = await run({ leak: "ids" });
  expect(failed(report)).toEqual([{ tool: "things_list", ids: "A's own", verdict: "fail", detail: "team A's own read holds team B's data: a BoxId, a ThingId" }]);
  expect(report.cases.filter((c) => c.tool === "thing_get" || c.tool === "thing_rename").map((c) => `${c.tool} (${c.ids}): ${c.verdict}`)).toEqual(["thing_get (ThingId: B's): pass", "thing_rename (ThingId: B's): pass"]);
  expect(report.unprobed).toEqual({});

  // So a lookup that leaks beside such a list still fails.
  const box: StandInTool = {
    name: "thing_box",
    readOnly: true,
    input: { type: "object", properties: { thingId: { $ref: "#/$defs/ThingId" } }, required: ["thingId"] },
    output: { type: "object", properties: { boxId: { $ref: "#/$defs/BoxId" } }, required: ["boxId"] },
    run: (_team, input, all) => {
      const found = all.flatMap((t) => t.things).find((t) => t.thingId === input.thingId);
      if (found === undefined) throw new Refusal("not_found", `No thing ${input.thingId}.`);
      return { boxId: found.boxId };
    },
  };
  expect(failed(await run({ leak: "ids", tools: [box] })).map((c) => c.tool)).toEqual(["things_list", "thing_box"]);
});

test("a write that sets team A's own name to one of team B's may say so after; one that shows B's rows still fails, in any of its calls", async () => {
  // note_rename renames the team's last-renamed note (welcome at first) and says from what, as the hub's renames do.
  // `lists`: it also lists every team's names; `joins`: it also shows another team's note under the old name, which
  // only the call after B's name was written into A's rows can show.
  const rename = (leak: "none" | "lists" | "joins"): StandInTool => {
    const last = new Map<unknown, string>();
    return {
      name: "note_rename",
      readOnly: false,
      input: { type: "object", properties: { name: { $ref: "#/$defs/NoteName" } }, required: ["name"] },
      output: { type: "object", properties: { note: { $ref: "#/$defs/Note" } }, required: ["note"] },
      run: (team, input, all) => {
        const from = last.get(team) ?? "welcome";
        const text = team.notes.get(from) ?? "";
        team.notes.delete(from);
        team.notes.set(input.name, text);
        last.set(team, input.name);
        // A name the team renamed from, not the welcome every team has: only B's own name, once A took it, is B's too.
        const elsewhere = from === "welcome" ? [] : all.filter((t) => t !== team).flatMap((t) => t.notes.get(from) ?? []);
        return {
          note: { name: input.name, text },
          next: `renamed ${from} to ${input.name}`,
          ...(leak === "lists" ? { everyone: all.flatMap((t) => [...t.notes.keys()]) } : {}),
          ...(leak === "joins" && elsewhere.length > 0 ? { sameNameElsewhere: elsewhere } : {}),
        };
      },
    };
  };
  const cases = async (leak: "none" | "lists" | "joins") => {
    const target = await standIn({ tools: [rename(leak)] });
    try {
      const session = async (team: Awaited<ReturnType<typeof target.team>>) => openSession(team.url, await team.key({ name: "cases", role: "admin" }));
      const a = await session(await target.team(""));
      const own = await readIds(a, target.contract);
      const b = await target.team("");
      // A name of team B's that carries its canary, as a seed's would: the first of B's that A lacks.
      const notes = target.data(b).notes;
      const kept = [...notes];
      notes.clear();
      notes.set(`${target.data(b).canary}-1`, `${target.data(b).canary} theirs`);
      for (const [name, text] of kept) notes.set(name, text);
      return await runTwoTeams({ a, b: await session(b), contract: target.contract, own, canaries: [target.data(b).canary] });
    } finally {
      await target.close();
    }
  };
  const apart = await cases("none");
  expect(apart.cases.filter((c) => c.tool === "note_rename")).toEqual([{ tool: "note_rename", ids: "NoteName: B's", verdict: "pass" }]);
  expect(failed(apart)).toEqual([]);
  // One that also lists every team's names shows B's: its case fails.
  expect(failed(await cases("lists")).filter((c) => c.tool === "note_rename").map((c) => c.verdict)).toEqual(["fail"]);
  // One whose answer after the rename to B's name joins on it and shows B's note: its case fails, though only that
  // third answer shows it.
  expect(failed(await cases("joins")).filter((c) => c.tool === "note_rename")).toEqual([{ tool: "note_rename", ids: "NoteName: B's", verdict: "fail", detail: "the answer holds team B's data (its canary)" }]);
});
