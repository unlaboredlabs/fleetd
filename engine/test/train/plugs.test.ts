import { expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";

test("merge train plugs default safely before the host service fills them", async () => {
  const path = "../../src/plugs/train.ts?unfilled";
  const train = (await import(path)) as typeof import("../../src/plugs/train.ts");
  expect(train.rowsOver.filled()).toBe(false);
  expect(train.rowsOver({} as Service, "team-1")).toBeUndefined();
});
