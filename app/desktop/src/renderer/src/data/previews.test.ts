import { describe, expect, it } from "vitest";
import type { AttachmentGetOutput } from "../../../shared/contracts";
import { createPreviews } from "./previews";
import { mapDisk } from "./previews.test-util";

const shot = (id: string, chars: number, preview = true): AttachmentGetOutput => ({
  attachmentId: id,
  name: `${id}.png`,
  mime: "image/jpeg",
  bytes: 1_000_000,
  dataB64: "A".repeat(chars),
  ...(preview ? { preview: true } : {}),
});

describe("kept previews", () => {
  it("keeps a preview and reads it back; never a file itself", async () => {
    const { disk, rows } = mapDisk();
    const kept = createPreviews(disk, 1000);
    await kept.keep("a", shot("F1", 100));
    await kept.keep("b", shot("F2", 100, false));
    expect(await kept.read("a")).toEqual(shot("F1", 100));
    expect(await kept.read("b")).toBeUndefined();
    expect([...rows.keys()]).toEqual(["a"]);
  });

  it("past its cap, lets the least recently shown go first", async () => {
    const { disk, rows } = mapDisk();
    let t = 0;
    const kept = createPreviews(disk, 1000, () => ++t);
    for (const id of ["F1", "F2", "F3", "F4", "F5", "F6"]) await kept.keep(id, shot(id, 150));
    // F1 shown again: it is now the most recent.
    expect(await kept.read("F1")).toBeDefined();
    await kept.keep("F7", shot("F7", 150));
    const left = [...rows.keys()].sort();
    expect(left).toEqual(["F1", "F4", "F5", "F6", "F7"]);
    expect([...rows.values()].reduce((n, r) => n + r.size, 0)).toBeLessThanOrEqual(1000);
  });

  it("clears every one, and a disk that fails reads as nothing kept", async () => {
    const { disk, rows } = mapDisk();
    const kept = createPreviews(disk, 1000);
    await kept.keep("a", shot("F1", 100));
    await kept.clear();
    expect(rows.size).toBe(0);
    const broken = createPreviews({ ...disk, get: () => Promise.reject(new Error("gone")), put: () => Promise.reject(new Error("full")) }, 1000);
    expect(await broken.read("a")).toBeUndefined();
    await expect(broken.keep("a", shot("F1", 100))).resolves.toBeUndefined();
  });
});
