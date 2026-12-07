import { expect, test } from "bun:test";
import { isScope, quietLine, sinkEnvName } from "../src/hub/vault/item.ts";


test("an item's quiet line never shows a value, and only the four scopes are scopes", () => {
  expect(quietLine("card", { brand: "visa", last4: "4242" } as never)).toBe("Visa ••4242");
  expect(quietLine("login", { sites: ["shop.example"] } as never)).toBe("shop.example");
  expect(quietLine("env", { secret: true } as never, "API_KEY")).toBe("API_KEY · secret");
  expect(["person", "project", "order", "hub", "team"].map(isScope)).toEqual([true, true, true, true, false]);
  expect(sinkEnvName({ kind: "env", path: ".env", secretKey: "TOKEN" } as never)).toBe("sink:env:TOKEN:.env");
});
