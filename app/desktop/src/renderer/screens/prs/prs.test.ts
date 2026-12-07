import { describe, expect, it } from "vitest";
import type { DiffLine, PrRow } from "../../../shared/contracts";
import { toPairs } from "./diffModel";
import { movedWords, stateLine } from "./words";

const row = (over: Partial<PrRow> = {}): PrRow => ({
  repo: "acme/storefront",
  number: 11,
  url: "https://github.com/acme/storefront/pull/11",
  title: "Receipts show the shop's local time",
  state: "open",
  review: { state: "pending", done: 1, needed: 3 },
  author: { role: "implementer", profile: "high" },
  createdAt: "2026-10-19T08:00:00.000Z",
  updatedAt: "2026-10-19T10:00:00.000Z",
  ...over,
});

const queue = (state: NonNullable<PrRow["queue"]>["state"], over: Partial<NonNullable<PrRow["queue"]>> = {}) => ({ changeId: "X1", state, length: 3, paused: false, ...over });

describe("where a PR is on its way to main", () => {
  it("puts GitHub's state first, and reads a state from a newer hub as plain open", () => {
    expect(stateLine(row({ state: "merged", queue: queue("ci_failed") })).word).toBe("merged");
    expect(stateLine(row({ state: "closed" })).sentence).toBe("Closed without merging.");
    expect(stateLine(row({ state: "draft" })).word).toBe("draft");
    expect(stateLine(row()).word).toBe("open");
    expect(stateLine(row({ queue: { ...queue("queued"), state: "teleporting" as never } })).word).toBe("open");
    expect(movedWords("ci_failed")).toBe("Checks failed");
    expect(movedWords("teleporting")).toBeUndefined();
  });
});

// As the hub sends them (prs/join.ts `queue`): a ready PR's reason without the train's "held: " tag.
const PEOPLE_REASON = "it waits for a person to merge it on GitHub, by its bot's Who merges and risk rules; a merge there is recorded";
const PEOPLE_RULE = "waits for a person: people merge this bot's PRs, and src/x.ts matches no merges-itself rule";

describe("a PR that waits for a person", () => {
  it("goes by the hub's heldFor alone, never by its words", () => {
    // The same words without the field: in line, as the hub counts it.
    const worded = row({ queue: queue("ready", { position: 0, length: 1, reason: PEOPLE_REASON, mergeRule: PEOPLE_RULE }) });
    expect(stateLine(worded)).toMatchObject({ word: "ready to merge", sentence: "Ready to merge, next in line." });
    // A PR that left ready keeps no hold, whatever came with it.
    expect(stateLine(row({ queue: queue("ci", { heldFor: "person" }) })).word).toBe("final checks");
  });
});
const line = (kind: DiffLine["kind"], text: string): DiffLine => ({ kind, text });

describe("the diff's rows", () => {
  it("pairs a run of deletions with the additions after it, side by side", () => {
    const pairs = toPairs([line("hunk", ""), line("context", "a"), line("del", "b"), line("del", "c"), line("add", "B"), line("context", "d")]);
    expect(pairs.map((p) => ("hunk" in p ? "hunk" : `${p.left?.text ?? "·"}|${p.right?.text ?? "·"}`))).toEqual(["hunk", "a|a", "b|B", "c|·", "d|d"]);
  });
});
