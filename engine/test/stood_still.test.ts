// The log says when an instance's one thread was held up (src/stood_still.ts).
import { expect, test } from "bun:test";
import { STILL_MS, stillLine, watchStill } from "../src/stood_still.ts";

test("a long computation is said with its length and its computing, a short one isn't", async () => {
  expect(stillLine(STILL_MS - 1, 500)).toBeUndefined();
  expect(stillLine(1203.4, 1100.2)).toBe("stood still for 1203 ms, 1100 ms of computing in it");
  const said: string[] = [];
  const timer = watchStill((line) => said.push(line));
  const until = performance.now() + STILL_MS + 300;
  while (performance.now() < until);
  for (let i = 0; i < 200 && said.length === 0; i++) await Bun.sleep(10);
  clearInterval(timer);
  expect(said[0]).toStartWith("stood still for ");
});
