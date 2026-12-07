// What a screen's browser downloads, as its Chrome tells of it: each one that completed, under a name unique in the
// list, copied into the session's own folder when the agent's agent-browser saved it elsewhere; and gone a day after.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { downloadPath, downloadsDir } from "../src/node/browser/downloads.ts";
import { tempHome } from "./helpers.ts";

const homes: { done: () => void }[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.done();
});
const home = () => {
  const h = tempHome();
  homes.push(h);
  return h.dir;
};

test("a download's path is only a plain name in its session's own folder", () => {
  const h = home();
  expect(downloadPath(h, "B1", "dummy.pdf")).toBe(join(downloadsDir(h, "B1"), "dummy.pdf"));
  for (const [id, name] of [["B1", "../x.pdf"], ["B1", ".."], ["B1", ""], ["../B1", "x.pdf"], ["B1/..", "x.pdf"]] as const) {
    expect(downloadPath(h, id, name)).toBeUndefined();
  }
});
