import { describe, expect, it } from "vitest";
import { ATTACHMENT_PART_BYTES, FIRST_PIECE_BYTES, UP_LAST_PIECE_BYTES } from "./desktop";
import { upload, type Call } from "./upload";

describe("upload", () => {

  it("sends a large one in pieces under one upload, then its last with attachment_put", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const call = (async (tool: string, input: Record<string, unknown>) => {
      calls.push([tool, input]);
      return tool === "attachment_part" ? { ok: true, output: { uploadId: "u1", bytes: 0 } } : { ok: true, output: { attachmentId: "att2", bytes: 0, sha256: "x" } };
    }) as unknown as Call;
    const seen: number[] = [];
    await upload(call, new Uint8Array(UP_LAST_PIECE_BYTES + ATTACHMENT_PART_BYTES + 5), "b.pdf", "application/pdf", (d) => seen.push(d));
    expect(calls.map(([tool, input]) => [tool, input.uploadId, input.offset])).toEqual([
      ["attachment_part", undefined, undefined],
      // A small first piece (transfer.ts pace), then a whole one on a link this fast, then the rest with the put.
      ["attachment_part", "u1", FIRST_PIECE_BYTES],
      ["attachment_put", "u1", undefined],
    ]);
    expect(seen.at(-1)).toBe(1);
    expect(seen.every((d, i) => i === 0 || d >= (seen[i - 1] ?? 0))).toBe(true);
  });
});
