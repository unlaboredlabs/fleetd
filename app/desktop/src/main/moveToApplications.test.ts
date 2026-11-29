import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  app: { getPath: () => "/nonexistent", isInApplicationsFolder: () => false, moveToApplicationsFolder: (): boolean => false },
  dialog: { showMessageBox: (_parent: unknown): Promise<{ response: number; checkboxChecked: boolean }> => Promise.resolve({ response: 1, checkboxChecked: false }) },
}));
vi.mock("electron", () => electron);
const { offerMoveToApplications, replaceOnConflict, shouldOfferMove } = await import("./moveToApplications");

describe("Move to Applications (Mac S3)", () => {
  const base = { mac: true, release: true, inApplications: false, declined: false, fixture: false };
  it("asks a Mac release build running outside /Applications", () => {
    expect(shouldOfferMove(base)).toBe(true);
  });
  it("never asks in /Applications, off a Mac, in a dev or test build, on sample data, or once told not to", () => {
    for (const over of [{ inApplications: true }, { mac: false }, { release: false }, { fixture: true }, { declined: true }]) expect(shouldOfferMove({ ...base, ...over })).toBe(false);
  });
  it("replaces an old copy in /Applications, never one that is running", () => {
    expect(replaceOnConflict("exists")).toBe(true);
    expect(replaceOnConflict("existsAndRunning")).toBe(false);
  });
});

// Edge's update check (desktop-update-check.sh) runs a release build outside /Applications: a question with no parent
// window runs modal inside the call on macOS and held the main process, so the app's updater never fetched the update.
it("is asked as a sheet on the window just shown, once, and never waited on", () => {
  const main = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
  const offers = [...main.matchAll(/^(.*)offerMoveToApplications\((\w+),/gmu)].map((m) => [m[1]?.trim(), m[2]]);
  expect(offers).toEqual([["void", "win"]]);
  const shown = main.indexOf("win.show();", main.indexOf("const createWindow"));
  expect(main.indexOf("void offerMoveToApplications(win,")).toBeGreaterThan(shown);
  expect(main.indexOf("void offerMoveToApplications(win,")).toBeLessThan(main.indexOf("});", shown));
});

describe("offerMoveToApplications", () => {
  it("parents every box on the window it is given", async () => {
    const asked: unknown[] = [];
    electron.dialog.showMessageBox = (parent: unknown) => {
      asked.push(parent);
      return Promise.resolve({ response: 0, checkboxChecked: false });
    };
    electron.app.moveToApplicationsFolder = () => {
      throw new Error("read-only");
    };
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const win = { id: 1 };
      expect(await offerMoveToApplications(win as never, { release: true, fixture: false })).toBe(false);
      // The question, then "couldn't move itself": both sheets on the window.
      expect(asked).toEqual([win, win]);
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  });
});
