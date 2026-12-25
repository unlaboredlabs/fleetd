import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("is the only place that formats a time of day", () => {
  const src = join(import.meta.dirname, "..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/u.test(f) && !/\.test\.|(^|\/)clock\.ts$/u.test(f));
  expect(files.length).toBeGreaterThan(500);
  const own = files.filter((f) => /toLocaleTimeString\(|new Date\([^)]*\)\.toLocaleString\(|\bhour: "(numeric|2-digit)"/u.test(readFileSync(join(src, f), "utf8")));
  expect(own).toEqual([]);
});
