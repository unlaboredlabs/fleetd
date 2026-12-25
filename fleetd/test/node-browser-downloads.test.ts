// What a screen's browser downloads, as its Chrome tells of it: each one that completed, under a name unique in the
// list, copied into the session's own folder when the agent's agent-browser saved it elsewhere; and gone a day after.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOWNLOADS_KEPT_MS, Downloads, downloadPath, downloadsDir, sweepDownloads } from "../src/node/browser/downloads.ts";
import { Storage } from "../src/node/storage.ts";
import { tempHome } from "./helpers.ts";
import { ledgerOn } from "./node/ledger.ts";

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

test("only expired legacy browser download directories enter the ledger for removal", async () => {
  const root = home();
  const folder = (id: string) => downloadsDir(root, id);
  const screen = `B${"ab".repeat(16)}`;
  for (const id of [screen, "B1", "B2"]) {
    await new Downloads(folder(id)).ready();
    writeFileSync(join(folder(id), "report.pdf"), "report");
  }
  mkdirSync(folder("personal"));
  symlinkSync(folder("personal"), folder("B3"));
  const db = new Database(":memory:");
  const storage = new Storage(root, ledgerOn(db));
  try {
    await sweepDownloads(root, ["B2"], Date.now() + DOWNLOADS_KEPT_MS + 1000);
    for (const id of [screen, "B1"]) expect(existsSync(folder(id))).toBe(false);
    for (const id of ["B2", "B3", "personal"]) expect(existsSync(folder(id))).toBe(true);
  } finally {
    await storage.close();
    db.close();
  }
});
