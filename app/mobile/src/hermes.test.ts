// The desktop modules the phone runs, as Hermes runs them: its Array has no toSorted, so a call to it throws in render
// and the app exits (the New Screen sheet did, W272). And the guard that keeps the next one out: the app is typed
// against ES2022's built-ins and the few newer ones Hermes has (hermes.d.ts), so CI's typecheck refuses the rest.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";


describe("The app's types", () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, path), "utf8");

  it("stop at the built-ins Hermes has: ES2022's, not expo's ESNext", () => {
    const lib = /"lib":\s*\[([^\]]*)\]/u.exec(read("../tsconfig.json"))?.[1];
    expect(lib?.split(",").map((l) => l.trim().replace(/"/gu, ""))).toEqual(["DOM", "ES2022"]);
  });

  it("add past ES2022 only what Hermes has", () => {
    const added = [...read("hermes.d.ts").matchAll(/^\s+(\w+)[<(]/gmu)].map((m) => m[1]);
    expect([...new Set(added)]).toEqual(["findLast", "findLastIndex"]);
  });
});
