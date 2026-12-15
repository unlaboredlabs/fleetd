import { describe, expect, test } from "vitest";
import { readTurnSteps, TurnStepsReader } from "./turnSteps";

const T0 = Date.parse("2026-12-12T10:00:00.000Z");

/** A read held until the test answers it, in the order asked. */
const held = () => {
  const out: { resolve: (r: Awaited<ReturnType<typeof readTurnSteps>>) => void; reject: (e: unknown) => void }[] = [];
  const read = () =>
    new Promise<Awaited<ReturnType<typeof readTurnSteps>>>((resolve, reject) => {
      out.push({ resolve, reject });
    });
  return { out, read };
};
const step = (text: string, s: number) => ({ text, at: T0 + s * 1000 });

describe("the lead's steps under its working line", () => {
  test("steps that move on faster than a read still get an answer: asks meanwhile fold into one read after it", async () => {
    const { out, read } = held();
    const r = new TurnStepsReader(read, () => undefined);
    r.want();
    // Three steps while the first read is out: no read thrown away, one more after it.
    r.want();
    r.want();
    r.want();
    expect(out).toHaveLength(1);
    out[0]!.resolve({ ok: true, steps: [step("Ran `a`", 1)] });
    await Promise.resolve();
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `a`", 1)] });
    expect(out).toHaveLength(2);
    out[1]!.resolve({ ok: true, steps: [step("Ran `a`", 1), step("Ran `b`", 2)] });
    await Promise.resolve();
    expect(out).toHaveLength(2);
    expect(r.view).toEqual({ t: "read", steps: [step("Ran `a`", 1), step("Ran `b`", 2)] });
  });
});
