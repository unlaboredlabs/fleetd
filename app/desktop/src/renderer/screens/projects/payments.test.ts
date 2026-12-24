import { expect, it } from "vitest";
import { cardLabel } from "./payments";

it("names a card by its label, never by its id in the vault", () => {
  expect(cardLabel({ ref: "vault:V0001", label: "Visa (Personal)" })).toBe("Visa (Personal)");
  expect(cardLabel({ ref: "vault:V0001" })).toBe("a card no longer in the vault");
  expect(cardLabel({ ref: "op://Personal/Visa" })).toBe("Visa (Personal)");
});
