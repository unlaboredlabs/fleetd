// The web door (src/managed/vm/guest/web.ts), as far as it shows without a machine: which coding programs have it,
// and that such a program is told where it is. What the door reaches is shown in real machines
// (src/managed/vm/check/inside.ts and reach.ts).
import { expect, test } from "bun:test";
import { programs } from "../../src/managed/driver/index.ts";
import { ROWS } from "../../src/managed/vm/check/programs/rows.ts";
import { MODEL_URL, WEB_ENV, WEB_URL } from "../../src/managed/vm/pair.ts";
import { Masker } from "../../src/node/mask.ts";

test("Claude Code, which fetches pages itself, has the web door and is started with it as its proxy for https alone", () => {
  expect(programs.claude.web).toBe(true);
  const start = ROWS.find((row) => row.name === "claude")!.start("/home/fleetd/work/a", "00000000-0000-4000-8000-000000000000");
  const doors = { commands: "commands", model: "model", upstream: "upstream" };
  const { env } = programs.claude.prepare(start, "", MODEL_URL).start(undefined, doors, () => new Masker());
  expect(env.HTTPS_PROXY).toBe(WEB_URL);
  // Model calls go to the model door, plain and direct: no setting sends http anywhere, and the door's own address is excepted.
  expect(env.ANTHROPIC_BASE_URL).toBe(MODEL_URL);
  expect(new URL(MODEL_URL).protocol).toBe("http:");
  expect((env.NO_PROXY ?? "").split(",")).toContain(new URL(MODEL_URL).hostname);
  expect(Object.keys(env).filter((name) => /proxy/i.test(name)).sort()).toEqual(Object.keys(WEB_ENV).sort());
});

test("only Claude Code and OpenCode fetch pages through the web door", () => {
  const enabled = Object.values(programs).filter(row => "web" in row && row.web);
  expect(enabled.map(row => row.name).sort()).toEqual(["claude", "opencode"]);
});
