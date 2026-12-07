import { describe, expect, it, vi } from "vitest";
import type * as ui from "../../ui";
import { addressOf, framePoint, isPaste } from "./live";

vi.mock("../../ui", async (actual) => ({ ...(await actual<typeof ui>()), toast: vi.fn() }));

const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };

describe("a person's input to a page they took over", () => {
  it("is in the frame's own pixels, wherever the frame is drawn and at whatever size", () => {
    expect(framePoint(150, 90, { left: 100, top: 40, width: 320, height: 200 }, { width: 1280, height: 800 })).toEqual({ x: 200, y: 200 });
  });

  it("takes ⌘V (Ctrl+V elsewhere) as a paste of this computer's clipboard, not as a key for the page", () => {
    const v = { key: "v", code: "KeyV" };
    expect(isPaste({ ...keys, ...v, metaKey: true }, "darwin")).toBe(true);
    expect(isPaste({ ...keys, ...v, ctrlKey: true }, "linux")).toBe(true);
    // An upper-case V, and a layout that types another letter on the V key.
    expect(isPaste({ ...keys, key: "V", code: "KeyV", ctrlKey: true }, "linux")).toBe(true);
    expect(isPaste({ ...keys, key: "м", code: "KeyV", metaKey: true }, "darwin")).toBe(true);
    // Not the other platform's modifier, not with Alt, not a plain v.
    expect(isPaste({ ...keys, ...v, ctrlKey: true }, "darwin")).toBe(false);
    expect(isPaste({ ...keys, ...v, metaKey: true, altKey: true }, "darwin")).toBe(false);
    expect(isPaste({ ...keys, ...v }, "linux")).toBe(false);
  });
});

describe("the address bar", () => {
  it("goes to an address as typed with its scheme, else over https", () => {
    expect(addressOf("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(addressOf("http://example.com")).toBe("http://example.com");
    expect(addressOf("  example.com/docs ")).toBe("https://example.com/docs");
  });
});
