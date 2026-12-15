import { describe, expect, it, vi } from "vitest";
import { outgoing } from "./chatView";
import { parseDrafts } from "./drafts";
import { androidPickerInput, choices, chipCaret, chipRanges, chipRuns, chipText, editChips, opensPicker, shiftSpans, type Catalog, type DraftChip } from "./modelChips";

const catalog: Catalog = {
  models: [
    { model: "astra", name: "GPT-6.3 Astra", efforts: ["medium", "high"], speeds: ["fast"] },
    { model: "opus", name: "Opus", efforts: ["high"], speeds: [] },
    { model: "other", name: "Other", efforts: [], speeds: [] },
  ],
  presets: [
    { name: "hard", model: "astra", effort: "high", speed: "fast" },
    { name: "old", model: "gone" },
    { name: "too fast", model: "opus", speed: "fast" },
  ],
};
const first = choices(catalog, { kind: "model" }, "");
const opus: DraftChip = { model: "opus", start: 0, end: 4 };

describe("model picker", () => {
  it("pairs Android hardware and batched keyboard slashes with their edit, never a paste alone", () => {
    const frame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", frame);
    try {
      const input = androidPickerInput();
      const open = vi.fn((...args: Parameters<typeof opensPicker>) => opensPicker(...args));
      input.slash();
      input.edit("", "/", 1, open);
      expect(open).toHaveLastReturnedWith(true);
      input.edit("with ", "with /", 6, open);
      expect(open).toHaveLastReturnedWith(false);
      input.slash();
      expect(open).toHaveLastReturnedWith(true);
      input.slash();
      input.edit("with Opus", "with /", 6, open);
      expect(open).toHaveLastReturnedWith(true);
      input.edit("Opus", "/", 1, open);
      expect(open).toHaveLastReturnedWith(false);
      input.slash();
      expect(open).toHaveLastReturnedWith(true);
      input.slash();
      input.edit("with Opus now", "with / now", 6, open);
      expect(open).toHaveLastReturnedWith(true);
      input.edit("", "pasted /", 8, open);
      expect(open).toHaveLastReturnedWith(false);
      input.edit("", "/", 1, open);
      frame.mock.calls.at(-1)![0]();
      input.slash();
      expect(open).toHaveLastReturnedWith(false);
      input.edit("a", "a/", 2, open);
      expect(open).toHaveLastReturnedWith(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("only opens for a typed slash on a word boundary, not a paste or a path", () => {
    for (const text of ["/", "with /", "🙂\n/"]) expect(opensPicker("/", text, text.length)).toBe(true);
    for (const text of ["https://", "/api/", "a/"]) expect(opensPicker("/", text, text.length)).toBe(false);
    expect(opensPicker(undefined, "/", 1)).toBe(false);
    expect(opensPicker("paste /", "paste /", 7)).toBe(false);
    expect(choices(catalog, { kind: "model" }, "api/v1")).toEqual([]);
  });

  it("offers only usable presets, first, and inserts the exact same chip as a manual choice", () => {
    expect(first.map((row) => row.label)).toEqual(["hard", "GPT-6.3 Astra", "Opus", "Other"]);
    expect(choices(catalog, { kind: "model" }, "HaR")).toEqual([first[0]]);
    const model = first[1]!.next;
    if (model.kind !== "effort") throw new Error("Expected effort");
    const effort = choices(catalog, model, "HI")[0]!.next;
    if (effort.kind !== "speed") throw new Error("Expected speed");
    const speed = choices(catalog, effort, "");
    expect(speed.map((row) => row.label)).toEqual(["Standard", "fast"]);
    expect(speed[1]!.next).toEqual(first[0]!.next);
    expect(first[0]!.next).toEqual({ kind: "insert", pick: { model: "astra", effort: "high", speed: "fast" }, text: "GPT-6.3 Astra high fast" });
  });

  it("skips optional and unavailable steps without naming defaults", () => {
    const model = first[1]!.next;
    if (model.kind !== "effort") throw new Error("Expected effort");
    const skip = choices(catalog, model, "").at(-1)!.next;
    if (skip.kind !== "speed") throw new Error("Expected speed");
    expect(choices(catalog, skip, "")[0]!.next).toEqual({ kind: "insert", pick: { model: "astra" }, text: "GPT-6.3 Astra" });
    expect(first[3]!.next).toEqual({ kind: "insert", pick: { model: "other" }, text: "Other" });
  });

  it("carries multiword filters into the next step without forcing a faster speed", () => {
    const [preset, model] = choices(catalog, { kind: "model" }, "astr hi fa");
    expect(preset).toEqual(first[0]);
    if (model?.next.kind !== "effort") throw new Error("Expected effort");
    const efforts = choices(catalog, model.next, model.query!);
    expect(efforts.map((row) => row.label)).toEqual(["high"]);
    const [effort] = efforts;
    if (effort?.next.kind !== "speed") throw new Error("Expected speed");
    expect(choices(catalog, effort.next, effort.query!).map((row) => row.next)).toEqual([preset!.next]);
    expect(choices(catalog, { kind: "model" }, "opus hi fa")).toEqual([]);
    expect(choices(catalog, { kind: "model" }, "astr standard")[0]?.next.kind).toBe("speed");
  });
});

describe("inline model chips", () => {
  it("crosses a whole chip on horizontal arrows and snaps interior taps to the closer edge", () => {
    const chip = { ...opus, start: 5, end: 28 };
    expect(chipCaret(chip, 28, 27)).toBe(5);
    expect(chipCaret(chip, 5, 6)).toBe(28);
    expect(chipCaret(chip, 1, 8)).toBe(5);
    expect(chipCaret(chip, 1, 21)).toBe(28);
  });

  it("keeps chip words together in the field without changing offsets or the sent text", () => {
    const text = "A-B fast or A-B fast";
    const chips = [{ model: "ab", start: 12, end: 20 }];
    const display = chipText(text, chips, true);
    expect(display).toBe("A-B fast or A\u2011B\u00a0fast");
    expect(chipText(display, chips, false)).toBe(text);
  });

  it("removes a whole chip on backspace, even beside identical letters, and shifts later chips", () => {
    const text = "Opuss Opus";
    expect(editChips(text, "Opus Opus", [opus, { ...opus, start: 6, end: 10 }], 4)).toEqual({
      text: "s Opus", caret: 0, chips: [{ ...opus, start: 2, end: 6 }],
    });
    expect(editChips("Opus", "🙂 Opus", [opus], 0).chips).toEqual([{ ...opus, start: 3, end: 7 }]);
    expect(editChips("Opus", "Opus Opus", [opus], 0).chips).toEqual([{ ...opus, start: 5, end: 9 }]);
    expect(editChips("Opus", "Opus!", [opus], 4).chips).toEqual([opus]);
    expect(editChips("Opus", "Ox", [opus], 4)).toEqual({ text: "x", caret: 1, chips: [] });
  });

  it("does not bind matching text pasted over a selection", () => {
    const text = "Opus with Opus";
    const chips = [opus, { ...opus, start: 10, end: 14 }];
    const paste = "Opus or Opus";
    expect(editChips(text, paste, chips, text.length, 0)).toEqual({ text: paste, caret: paste.length, chips: [] });
    expect(editChips(text, paste, chips, text.length, 5).chips).toEqual([opus]);
  });

  it("only styles recorded offsets, and preserves them across draft restore, trimming and quoting", () => {
    const body = "  Opus /opus Opus  ";
    const chips = [{ ...opus, start: 13, end: 17 }];
    const restored = parseDrafts({ bot: { text: body, chips: [null, ...chips, { ...opus, end: 90 }] } }, 0);
    expect(restored.bot?.chips).toEqual(chips);
    const sent = outgoing(body, 0, { quote: "Opus", id: "msg", part: 0 })!.text;
    const wire = shiftSpans(chips, sent.length - body.trimEnd().length);
    const words = "Opus /opus Opus";
    expect(chipRuns(words, chipRanges(words, wire, sent.length - words.length))).toEqual([
      { text: "Opus /opus ", chip: false }, { text: "Opus", chip: true },
    ]);
    expect(chipRanges(words, [{ model: "opus" }])).toEqual([]);
  });
});
