import { describe, expect, it } from "vitest";
import { cardLabel, money, NO_CARD, cardOptions } from "./payments";

describe("a bot's payments", () => {
  it("offers the person's cards, the one picked even if no longer listed, and no card", () => {
    const cards = [{ ref: "op://Shared/Amex", title: "Amex", vault: "Shared" }];
    expect(cardOptions(cards, "op://Personal/Visa").map((o) => o.label)).toEqual(["Visa (Personal)", "Amex (Shared)", "No card"]);
    expect(cardOptions(cards, undefined).at(-1)?.value).toBe(NO_CARD);
  });
});

describe("money and cards in the person's words", () => {
  it("says an amount as they read money, and a card by its name and vault", () => {
    expect(money("129.90", "EUR")).toMatch(/129\.90/u);
    expect(money("129.90", "XYZ1")).toBe("129.90 XYZ1");
    expect(cardLabel({ ref: "op://Personal/Visa" })).toBe("Visa (Personal)");
  });
});
