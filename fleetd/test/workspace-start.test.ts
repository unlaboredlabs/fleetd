// `fleetd workspace start` where another holds what it needs, as the second quality sweep found it: on Linux a second
// workspace on a taken port started without a word (Bun's SO_REUSEPORT), the kernel splitting connections between the
// two; one on a running workspace's home ran a second workspace on the same database.
import { afterAll, expect, test } from "bun:test";
import { closeSync } from "node:fs";
import { build, holdHome } from "../src/hub/serve/index.ts";
import { hubHome, tempHome } from "./helpers.ts";

const home = hubHome();
const { hub } = build(home.dir, { host: "127.0.0.1", port: 0 });
afterAll(() => {
  hub.db.close();
  home.done();
});

test("one workspace per home: a second start is refused with the first's pid and address", async () => {
  const dir = tempHome();
  try {
    const held = await holdHome(dir.dir, "127.0.0.1:4790", 0);
    expect(typeof held).toBe("number");
    expect(await holdHome(dir.dir, "127.0.0.1:4791", 0)).toBe(
      `a workspace already runs on ${dir.dir} (pid ${process.pid}, at 127.0.0.1:4790). Stop it first (fleetd workspace stop), or give this one a home of its own (--home <dir>).`,
    );
    closeSync(held as number);
  } finally {
    dir.done();
  }
});
