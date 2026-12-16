import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { scan } from "../../src/node/repos/index.ts";
import { tempHome } from "../helpers.ts";

test("a scan stops reading configs after 200 distinct, complete checkouts in traversal order", async () => {
  const home = tempHome();
  const src = join(home.dir, "src");
  const team = join(src, "team");
  const projects = Array.from({ length: 201 }, (_, index) => join(team, `repo-${100 + index}`));
  const first = join(src, "Demo");
  for (const path of [first, join(src, "demo"), join(src, "other.fleetd-partial-1"), ...projects, join(home.dir, "code", "later")]) {
    mkdirSync(join(path, ".git"), { recursive: true });
  }
  writeFileSync(join(first, ".git", "config"), '[remote "upstream"]\nurl = other\n[remote "origin"]\nurl = demo');
  const read = spyOn(fs, "readFile");
  const list = spyOn(fs, "readdir");
  try {
    const result = await scan(home.dir);
    expect(result.cloneRoot).toBe(src);
    expect(result.repos).toEqual([{ path: first, remote: "demo" }, ...projects.slice(0, 199).map(path => ({ path }))]);
    expect(read).toHaveBeenCalledTimes(200);
    expect(list.mock.calls.map(([dir]) => dir)).toEqual([src, team]);
  } finally {
    list.mockRestore();
    read.mockRestore();
    home.done();
  }
});
