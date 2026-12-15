
import { describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  app: { getPath: () => "/nonexistent", isInApplicationsFolder: () => false, moveToApplicationsFolder: (): boolean => false },
  dialog: { showMessageBox: (_parent: unknown): Promise<{ response: number; checkboxChecked: boolean }> => Promise.resolve({ response: 1, checkboxChecked: false }) },
}));
vi.mock("electron", () => electron);
const { replaceOnConflict } = await import("./moveToApplications");

describe("Move to Applications (Mac S3)", () => {
  it("replaces an old copy in /Applications, never one that is running", () => {
    expect(replaceOnConflict("exists")).toBe(true);
    expect(replaceOnConflict("existsAndRunning")).toBe(false);
  });
});
