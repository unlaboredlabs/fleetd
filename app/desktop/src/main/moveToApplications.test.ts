
import { describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  app: { getPath: () => "/nonexistent", isInApplicationsFolder: () => false, moveToApplicationsFolder: (): boolean => false },
  dialog: { showMessageBox: (_parent: unknown): Promise<{ response: number; checkboxChecked: boolean }> => Promise.resolve({ response: 1, checkboxChecked: false }) },
}));
vi.mock("electron", () => electron);
const { replaceOnConflict, shouldOfferMove } = await import("./moveToApplications");

describe("Move to Applications (Mac S3)", () => {
  const base = { mac: true, release: true, inApplications: false, declined: false, fixture: false };
  it("never asks in /Applications, off a Mac, in a dev or test build, on sample data, or once told not to", () => {
    for (const over of [{ inApplications: true }, { mac: false }, { release: false }, { fixture: true }, { declined: true }]) expect(shouldOfferMove({ ...base, ...over })).toBe(false);
  });
  it("replaces an old copy in /Applications, never one that is running", () => {
    expect(replaceOnConflict("exists")).toBe(true);
    expect(replaceOnConflict("existsAndRunning")).toBe(false);
  });
});
