import { describe, expect, it } from "vitest";
import type { BrowserInput } from "./desktop";
import { characters, KeyField } from "./screen";

describe("typing on the page", () => {
  // The page's text field: text goes in at its end, a delete takes the character before it.
  const page = (inputs: readonly BrowserInput[], text = ""): string => {
    for (const i of inputs) {
      if (i.kind === "text") text += i.text;
      else if (i.kind === "key" && i.key === "Backspace" && i.action === "down") text = characters(text).slice(0, -1).join("");
    }
    return text;
  };
  // The keyboard into the hidden field as iOS does it: each key press, then the field's whole text after it.
  const type = (field: KeyField, steps: readonly (readonly [key: string, text: string])[]): BrowserInput[] =>
    steps.flatMap(([key, text]) => [...field.pressed(key), ...field.changed(text)]);

  it("sends a word typed one key at a time once, not each key with all before it", () => {
    const field = new KeyField();
    const sent = type(field, [["h", "h"], ["e", "he"], ["l", "hel"], ["l", "hell"], ["o", "hello"]]);
    expect(sent).toEqual(["h", "e", "l", "l", "o"].map((text) => ({ kind: "text", text })));
    expect(page(sent)).toBe("hello");
  });
});
