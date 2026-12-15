// Ports crates/fleetd/src/hub/policy.rs's tests: the repo policy file, its checks, and its 60 s cache.
import { expect, test } from "bun:test";
import { Policies, toolRules } from "../src/hub/policy/index.ts";
import { ToolError } from "../src/shared/errors.ts";

test("a launch's tool rules come from the file, none without one, and a broken file refuses it", async () => {
  let text: string | undefined;
  let now = 1_792_231_200_000;
  const p = new Policies(async () => text, { now: () => now });
  const a = { machineId: "lab-a", projectId: "pa" };
  expect(await toolRules(p, a)).toEqual({ allow: [], deny: [] });
  text = 'tools:\n  allow: ["Bash(npm test:*)"]\n  deny: ["Bash(git push:*)", "WebFetch"]\n';
  p.invalidate(a);
  expect(await toolRules(p, a)).toEqual({ allow: ["Bash(npm test:*)"], deny: ["Bash(git push:*)", "WebFetch"] });
  text = "tools: [oops]\n";
  now += 60_001;
  await expect(toolRules(p, a)).rejects.toBeInstanceOf(ToolError);
});
