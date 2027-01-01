// A managed Claude Code goes on from the conversation the service has, but for what it saved of its tools: it would
// send those again as they were when the conversation began. On a real transcript (../node/saved_request.test.ts).
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../../src/managed/driver/claude.ts";
import type { Operations } from "../../src/managed/driver/operations.ts";
import { CUT, endOf, LONG, OLD, SESSION } from "../../src/managed/vm/check/programs/resumed.ts";
import { tempHome } from "../helpers.ts";

const REAL = readFileSync(join(import.meta.dir, "../fixtures/claude-sessions/2.1.314-tool-changed.jsonl"), "utf8");
const homes = [tempHome(), tempHome(), tempHome()];
afterAll(() => homes.forEach((home) => home.done()));

/** A program's home, and the conversation as the service has it after each save. */
function program(n: number, saved = "", sessionId = "s1", cwd = "/home/fleetd/src/app") {
  const home = realpathSync(homes[n]!.dir);
  const its = { saved, from: [] as number[] };
  const talk = async (at: number, bytes: Uint8Array) => {
    its.from.push(at);
    its.saved = Buffer.concat([Buffer.from(its.saved).subarray(0, at), bytes]).toString();
  };
  const start = { sessionId, cwd, program: "claude", args: [], env: {}, transcript: "", files: [] };
  const conversation = claude.prepare(start, "", "").conversation(home, (lines) => lines, { talk } as unknown as Operations);
  return { home, its, conversation, save: async () => (await conversation.snapshot(undefined))(true) };
}

test("it is given its conversation without its saved tools, and the next save has it that way too", async () => {
  const file = ".claude/projects/-home-fleetd-src-app/s1.jsonl";
  const { home, its, conversation, save } = program(0, `${JSON.stringify(file)}\n${REAL.trimEnd()}\n`);
  expect(its.saved).toContain("OLD-ALPHA");
  expect(await conversation.restore(Buffer.from(its.saved))).toBe(file);
  const given = readFileSync(join(home, file), "utf8");
  expect(given).not.toContain("OLD-ALPHA");
  expect(given.split("\n").length).toBe(REAL.trimEnd().split("\n").length + 1 - 3);

  const said = (n: number) => `${JSON.stringify({ type: "user", uuid: `u${n}`, message: { role: "user", content: `new ${n}` } })}\n`;
  appendFileSync(join(home, file), said(1));
  await save();
  expect(its.saved).toBe(`${JSON.stringify(file)}\n${given}${said(1)}`);
  appendFileSync(join(home, file), said(2));
  const had = Buffer.byteLength(its.saved);
  await save();
  expect(its.from).toEqual([0, had]);
  expect(its.saved).toBe(`${JSON.stringify(file)}\n${given}${said(1)}${said(2)}`);

  // One without any is as it was, to the byte, and goes on where it was.
  const plain = program(1, its.saved);
  await plain.conversation.restore(Buffer.from(plain.its.saved));
  expect(readFileSync(join(plain.home, file), "utf8")).toBe(`${given}${said(1)}${said(2)}`);
  appendFileSync(join(plain.home, file), said(3));
  await plain.save();
  expect(plain.its.from).toEqual([Buffer.byteLength(its.saved)]);
});

// The real program goes on from it in the machine image's check (src/managed/vm/check/programs/resumed.ts).
test("given only the end of a long conversation, whose first message names one that isn't there, its saved tools are out of that too", async () => {
  const end = endOf(LONG, CUT).toString();
  const [name, first] = end.split("\n");
  expect(end.includes(`"uuid":"${(JSON.parse(first!) as { parentUuid: string }).parentUuid}"`)).toBe(false);
  expect(end).toContain(OLD);
  const { home, conversation } = program(2, end, SESSION, "/home/fleetd/work/claude-long");
  await conversation.restore(Buffer.from(end));
  const given = readFileSync(join(home, JSON.parse(name!) as string), "utf8");
  expect(given).not.toContain(OLD);
  expect(given.startsWith(`${first}\n`)).toBe(true);
});
