// Ports crates/fleetd/src/hub/policy.rs's tests: the repo policy file, its checks, and its 60 s cache.
import { expect, test } from "bun:test";
import { executors } from "../src/hub/executor/index.ts";
import { nodePolicySource, Policies, toolRules } from "../src/hub/policy/index.ts";
import { ToolError } from "../src/shared/errors.ts";
import { kit } from "./work-kit.ts";

test("a launch waits for a slow policy read and applies its denies", async () => {
  const { hub } = kit();
  const executor = executors(hub);
  const ref = { machineId: "devbox", projectId: "p1" };
  const reads: string[] = [];
  executor.attach(ref.machineId, {
    linkId: 1,
    send(frame) {
      const policyRead = frame.call.op === "read_file";
      if (policyRead && reads.push(frame.id) === 1) return;
      const ok = policyRead ? { kind: "file" as const, contents: 'tools:\n  deny: ["WebFetch"]\n' } : { kind: "done" as const };
      queueMicrotask(() => executor.handleFrame(ref.machineId, { t: "session_reply", id: frame.id, result: { ok } }));
    },
  });
  try {
    await executor.awaitLive(ref.machineId);
    const policies = new Policies(nodePolicySource(hub, 10), hub.clock);
    expect(await toolRules(policies, ref)).toEqual({ allow: [], deny: ["WebFetch"] });
    expect(reads).toHaveLength(2);
    expect(new Set(reads).size).toBe(1);
  } finally {
    executor.detach(ref.machineId);
  }
});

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
