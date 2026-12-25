import { describe, expect, it } from "vitest";
import { choose, merge, movesPr, peekPr, readPr } from "./api";

describe("pr api cache & deduplication", () => {
  it("deduplicates concurrent reads, serves peekPr immediately, and invalidates on choose", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hub = {
      call: async (tool: string) => {
        calls++;
        if (tool === "pr_get") {
          await gate;
          return { ok: true, output: { pr: { repo: "acme/shop", number: 42, title: "Fix", state: "open" }, reviews: [] } };
        }
        return { ok: true, output: { ok: true } };
      },
    };

    const p1 = readPr(hub as never, "acme/shop", 42);
    const p2 = readPr(hub as never, "acme/shop", 42);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1).toEqual(r2);
    expect(peekPr(hub as never, "acme/shop", 42)?.ok).toBe(true);

    // Subsequent read hits cache (0 extra RPCs).
    await readPr(hub as never, "acme/shop", 42);
    expect(calls).toBe(1);

    // Submitting a review choice invalidates the cached PR.
    await choose(hub as never, "acme/shop", 42, "merge");
    expect(peekPr(hub as never, "acme/shop", 42)).toBeUndefined();
  });

  it("revalidates on forced open read so newer review verdicts replace the cached snapshot", async () => {
    let calls = 0;
    let verdict: "pending" | "approved" = "pending";
    const hub = {
      call: async () => {
        calls++;
        return { ok: true, output: { pr: { repo: "acme/shop", number: 7, title: "Fix", state: "open" }, reviews: [{ id: "r1", verdict }] } };
      },
    };

    const first = await readPr(hub as never, "acme/shop", 7);
    expect(first.ok).toBe(true);
    expect(calls).toBe(1);

    // Verdict updates on the hub while the user is away; forced read on open must bypass cache and refresh peekPr.
    verdict = "approved";
    const fresh = await readPr(hub as never, "acme/shop", 7, true);
    expect(calls).toBe(2);
    expect(fresh.ok).toBe(true);
    if (fresh.ok) expect((fresh.value.reviews[0] as { verdict: string }).verdict).toBe("approved");
    const peeked = peekPr(hub as never, "acme/shop", 7);
    expect(peeked?.ok).toBe(true);
    if (peeked?.ok) expect((peeked.value.reviews[0] as { verdict: string }).verdict).toBe("approved");
  });
});

describe("merging from the phone", () => {
  it("asks for this PR and reads it again, refused or not", async () => {
    for (const ok of [true, false]) {
      const asked: unknown[] = [];
      const hub = {
        call: async (tool: string, input: unknown) => {
          if (tool === "pr_get") return { ok: true, output: { pr: { repo: "acme/shop", number: 9, title: "Fix", state: "open" }, reviews: [] } };
          asked.push([tool, input]);
          return ok ? { ok: true, output: { asked: true } } : { ok: false, error: { code: "failed", message: "acme/shop#9 is on hold." } };
        },
      };
      await readPr(hub as never, "acme/shop", 9);
      expect((await merge(hub as never, "acme/shop", 9)).ok).toBe(ok);
      expect(asked).toEqual([["pr_merge", { repo: "acme/shop", number: 9 }]]);
      expect(peekPr(hub as never, "acme/shop", 9)).toBeUndefined();
    }
  });

  it("follows only its own PR's moves", () => {
    const data = { repo: "Acme/shop", prNumber: 9 };
    expect(movesPr({ type: "change.held", data }, "acme/shop", 9)).toBe(true);
    expect(movesPr({ type: "pr.merged", data }, "acme/shop", 9)).toBe(true);
    expect(movesPr({ type: "pr.merged", data }, "acme/shop", 8)).toBe(false);
    expect(movesPr({ type: "chat.message", data }, "acme/shop", 9)).toBe(false);
  });
});
