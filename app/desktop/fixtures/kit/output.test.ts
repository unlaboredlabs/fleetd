import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareOutput } from "./output.ts";

it("keeps check fixtures out of the checkout and refuses to reuse an existing directory", () => {
  const root = mkdtempSync(join(tmpdir(), "check-fixtures-"));
  const dir = join(root, "fixtures");
  try {
    vi.stubEnv("FLEETD_CHECK_FIXTURES", undefined);
    expect(prepareOutput(root)).toBe(root);
    vi.stubEnv("FLEETD_CHECK_FIXTURES", dir);
    expect(prepareOutput(root)).toBe(dir);
    expect(existsSync(dir)).toBe(true);
    expect(() => prepareOutput(root)).toThrow(/EEXIST/);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { force: true, recursive: true });
  }
});
