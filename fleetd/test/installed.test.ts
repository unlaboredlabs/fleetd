// What fleetd notes it put on a machine, for its uninstall: only what the machine didn't have before.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { noteUpdatesOff, notingClaude, notingFile, readInstalled } from "../src/shared/installed.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
const before = process.env.FLEETD_HOME;
beforeEach(() => {
  home = tempHome();
  process.env.FLEETD_HOME = join(home.dir, "fleet");
});
afterEach(() => {
  if (before === undefined) delete process.env.FLEETD_HOME;
  else process.env.FLEETD_HOME = before;
  home.done();
});

test("a program fleetd put where there was none is noted; one that was there before never is", () => {
  const gh = join(home.dir, "gh");
  const mine = notingFile(gh);
  writeFileSync(gh, "x");
  mine();
  notingFile(gh)();
  const claude = notingClaude(home.dir);
  claude();
  noteUpdatesOff("/h/.claude/settings.json");
  noteUpdatesOff("/h/.claude/settings.json");
  expect(readInstalled()).toEqual({ claude: true, files: [gh], updatesOff: ["/h/.claude/settings.json"] });
});

test("nothing is noted for a machine that had them", () => {
  const agy = join(home.dir, "agy");
  writeFileSync(agy, "x");
  notingFile(agy)();
  mkdirSync(join(home.dir, ".local/share/claude"), { recursive: true });
  notingClaude(home.dir)();
  expect(readInstalled()).toEqual({});
});
