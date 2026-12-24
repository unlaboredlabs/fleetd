import { expect, it } from "vitest";
import type { Automation } from "../../../shared/contracts";
import { usageWord } from "./watchModel";

const day = (lastDay: Automation["lastDay"]) => usageWord({ lastDay } as Automation);

it("never makes up a cost for looks whose endpoint publishes no price", () => {
  expect(day({ runs: 3, spoke: 0, costUsd: 0.42 })).toBe("$0.42 in 24 h");
  expect(day({ runs: 3, spoke: 0, costUsd: 0, noPrice: true })).toBe("No price");
  expect(day({ runs: 3, spoke: 0, costUsd: 0.42, noPrice: true })).toBe("$0.42+ in 24 h");
});
