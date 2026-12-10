import { describe, expect, it } from "vitest";
import { PLACE_KEPT_MS, takePlace, writePlaces } from "./keptPlace";

const memory = () => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
};

const T = 1_800_000_000_000;

describe("a chat's place across a reload or a restart", () => {
  it("comes back once, for its own chat, and the other chats' stay", () => {
    const s = memory();
    writePlaces(
      s,
      new Set(["a", "b"]),
      new Map([
        ["a", { id: "m1", top: 37 }],
        ["b", { id: "m9", top: 0 }],
      ]),
      T,
    );
    expect(takePlace(s, "c", T + 2000)).toBeUndefined();
    expect(takePlace(s, "a", T + 2000)).toEqual({ id: "m1", top: 37 });
    expect(takePlace(s, "a", T + 3000)).toBeUndefined();
    expect(takePlace(s, "b", T + 4000)).toEqual({ id: "m9", top: 0 });
    expect(s.items.size).toBe(0);
  });

  it("comes back only within PLACE_KEPT_MS of the page going: a chat opened the next day opens at its end", () => {
    const s = memory();
    writePlaces(s, new Set(["a"]), new Map([["a", { id: "m1", top: 5 }]]), T);
    expect(takePlace(s, "a", T + PLACE_KEPT_MS + 1)).toBeUndefined();
    writePlaces(s, new Set(["a"]), new Map([["a", { id: "m1", top: 5 }]]), T);
    expect(takePlace(s, "a", T + PLACE_KEPT_MS)).toEqual({ id: "m1", top: 5 });
    // A clock set back is no place either.
    writePlaces(s, new Set(["a"]), new Map([["a", { id: "m1", top: 5 }]]), T);
    expect(takePlace(s, "a", T - 1)).toBeUndefined();
  });

  it("writes nothing when every chat is at its end, clearing what an earlier page wrote", () => {
    const s = memory();
    writePlaces(s, new Set(["a"]), new Map([["a", { id: "m1", top: 5 }]]), T);
    writePlaces(s, new Set(["a"]), new Map(), T + 1);
    expect(s.items.size).toBe(0);
    expect(takePlace(s, "a", T + 2)).toBeUndefined();
  });

  it("reads nothing out of what it didn't write, and survives storage that refuses", () => {
    const s = memory();
    for (const bad of [
      "{",
      "null",
      '{"a":{"id":"m","top":1}}',
      `{"a":{"id":"","top":1,"at":${String(T)}},"b":{"id":"m","top":"1","at":${String(T)}}}`,
    ]) {
      s.items.set("fleetd.chatPlaces.v1", bad);
      expect(takePlace(s, "a", T)).toBeUndefined();
      expect(takePlace(s, "b", T)).toBeUndefined();
    }
    const full = {
      ...memory(),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() =>
      writePlaces(full, new Set(["a"]), new Map([["a", { id: "m1", top: 5 }]]), T),
    ).not.toThrow();
  });

  it("keeps the other windows' chats: a session or menu bar window going after the main one clears none of its places", () => {
    const s = memory();
    // The main window's pagehide, then a session window's, which shows no chat, then another chat's window's.
    writePlaces(s, new Set(["a"]), new Map([["a", { id: "m1", top: 12 }]]), T);
    writePlaces(s, new Set(), new Map(), T + 1);
    writePlaces(s, new Set(["b"]), new Map([["b", { id: "m7", top: 3 }]]), T + 2);
    expect(takePlace(s, "a", T + 2000)).toEqual({ id: "m1", top: 12 });
    expect(takePlace(s, "b", T + 2000)).toEqual({ id: "m7", top: 3 });
  });

  it("drops another window's place once it is past PLACE_KEPT_MS, not carrying it on with each later write", () => {
    const s = memory();
    writePlaces(s, new Set(["a"]), new Map([["a", { id: "m1", top: 12 }]]), T);
    writePlaces(s, new Set(), new Map(), T + PLACE_KEPT_MS - 1);
    writePlaces(s, new Set(), new Map(), T + PLACE_KEPT_MS + 1);
    expect(s.items.size).toBe(0);
  });
});
