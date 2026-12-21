import { expect, it } from "vitest";
import { typedCall, type TimeSpansInput } from "../../../shared/contracts";
import { readSpanBatch } from "./data";

const base: TimeSpansInput = { scope: { kind: "order", workstreamId: "W8" }, since: "2026-08-01T00:00:00Z", limit: 500 };

it("shows the first page immediately, then follows sparse cursors without losing spans or the last coverage", async () => {
  const ids = [12, 34, 57, 91];
  const cursors: unknown[] = [];
  const call = typedCall((_tool, input) => {
    cursors.push(input);
    const id = ids.shift();
    if (id === undefined) throw new Error("read past the end");
    return Promise.resolve({ ok: true, output: { spans: [{ id }], nextAfterId: ids.length === 0 ? undefined : id, coverage: { complete: ids.length === 0, gaps: [] } } });
  });
  const { signal } = new AbortController();
  let batch = await readSpanBatch(call, base, undefined, signal);
  expect(cursors).toEqual([base]);
  const all = [...batch.spans];
  while (batch.nextAfterId !== undefined) {
    batch = await readSpanBatch(call, base, batch.nextAfterId, signal);
    all.push(...batch.spans);
  }
  expect(cursors).toEqual([base, ...[12, 34, 57].map((afterId) => ({ ...base, afterId }))]);
  expect(all.map((span) => span.id)).toEqual([12, 34, 57, 91]);
  expect(batch.coverage.complete).toBe(true);
});

it("never continues a cancelled order's read or reports a failed read as complete", async () => {
  const controller = new AbortController();
  const call = typedCall(() => {
    controller.abort();
    return Promise.resolve({ ok: true, output: { spans: [{ id: 8 }], nextAfterId: 8 } });
  });
  await expect(readSpanBatch(call, base, 7, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  const failed = typedCall(() => Promise.resolve({ ok: false, error: { code: "offline", message: "Offline" } }));
  await expect(readSpanBatch(failed, base, 7, new AbortController().signal)).rejects.toMatchObject({ error: { code: "offline" } });
});
