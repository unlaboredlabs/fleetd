// From app/desktop. Use Playwright's own discovery, including the asks and
// platform tests. A new test gets the median cost until measured.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import times from "./desktop-screen-times.json" with { type: "json" };

const [part, count] = process.argv[2].split("/").map(Number);
const list = (...args) => {
  const output = execFileSync("pnpm", ["exec", "playwright", "test", "-c", "qa/playwright.config.ts",
    "--project=screens", "--list", "--reporter=list", ...args], { encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0" } });
  const tests = output.split("\n").map(line => line.trim()).filter(line => line.startsWith("[screens] › "));
  if (!tests.length || tests.length !== Number(output.match(/Total: (\d+) tests? in /)?.[1])) throw Error("Incomplete Playwright list");
  return tests;
};

// Median seconds in five Linux runs, Dec 27–28. Longest first into the
// lightest shard. Use the complete title and file for Playwright's selector.
const jobs = Array.from({ length: count }, () => ({ seconds: 0, tests: [] }));
const seconds = test => times[test.split(" › ").at(-1)] ?? 25;
for (const test of list().sort((a, b) => seconds(b) - seconds(a))) {
  const job = jobs.reduce((a, b) => a.seconds <= b.seconds ? a : b);
  job.tests.push(test);
  job.seconds += seconds(test);
}
const { tests } = jobs[part - 1];
const file = join(process.env.RUNNER_TEMP, "screens.txt");
writeFileSync(file, tests.join("\n") + "\n");
// Fail closed if Playwright's selector syntax changes or a title is ambiguous.
if (JSON.stringify(list("--test-list", file).sort()) !== JSON.stringify(tests.sort())) throw Error("Wrong screen selection");
console.log(`Shard ${part}/${count}: ${tests.length} tests, estimated worker seconds: ${jobs.map(job => job.seconds).join(", ")}`);
