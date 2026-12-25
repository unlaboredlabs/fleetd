import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const shown: string[] = [];
const asked: string[] = [];
let pick: (name: string) => string = () => "";
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: {
    showSaveDialog: ({ defaultPath }: { defaultPath: string }) => {
      asked.push(defaultPath);
      const filePath = pick(defaultPath);
      return Promise.resolve({ canceled: filePath === "", filePath });
    },
  },
  shell: { showItemInFolder: (path: string) => void shown.push(path) },
}));
const { savePageFile, saveReport } = await import("./report");
const { showSaved } = await import("./files");

const dir = mkdtempSync(join(tmpdir(), "fleetd-report-test-"));
const sender = {} as WebContents;
const print = vi.fn((html: string) => Promise.resolve(Buffer.from(`%PDF ${html}`)));
beforeEach(() => {
  shown.length = 0;
  asked.length = 0;
  print.mockClear();
  pick = (name) => join(dir, name);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("saves a report as a PDF under its title, and says where, without opening its folder over the app", async () => {
  const name = "Autumn payments who owes what.pdf";
  expect(await saveReport({ title: "Autumn payments: who owes / what", html: "<p>£40</p>", kind: "document" }, sender, print)).toEqual({ ok: true, path: join(dir, name), name });
  expect(asked).toEqual([name]);
  expect(readFileSync(join(dir, asked[0] ?? ""), "utf8")).toBe("%PDF <p>£40</p>");
  expect(shown).toEqual([]);
  expect(showSaved(join(dir, name))).toEqual({ ok: true });
  expect(shown).toEqual([join(dir, name)]);
});

it("saves an HTML report as the page it is", async () => {
  expect(await saveReport({ title: "Build times", html: "<!doctype html>x", kind: "page" }, sender, print)).toMatchObject({ ok: true, name: "Build times.html" });
  expect(readFileSync(join(dir, "Build times.html"), "utf8")).toBe("<!doctype html>x");
  expect(print).not.toHaveBeenCalled();
});

it("saves a file a bot's page made, byte for byte, under a name that stays where the person picks", async () => {
  const bytes = Uint8Array.from([0, 255, 128, 10]);
  expect(await savePageFile({ name: "../../reading\u202Egnp.list.bin", bytes }, sender)).toMatchObject({ ok: true, name: "reading gnp.list.bin" });
  expect([...readFileSync(join(dir, asked[0] ?? ""))]).toEqual([...bytes]);
  pick = () => "";
  expect(await savePageFile({ name: "a.bin", bytes }, sender)).toEqual({ ok: true });
});

it("prints nothing when the person cancels, and says why when it can't be saved", async () => {
  pick = () => "";
  expect(await saveReport({ title: "Owed", html: "x", kind: "document" }, sender, print)).toEqual({ ok: true });
  expect(print).not.toHaveBeenCalled();
  pick = () => join(dir, "gone", "Owed.pdf");
  const out = await saveReport({ title: "Owed", html: "x", kind: "document" }, sender, print);
  expect(out.ok ? "" : out.message).toMatch(/^The report couldn't be saved: .*ENOENT/u);
  expect(readdirSync(dir)).not.toContain("Owed.pdf");
});
