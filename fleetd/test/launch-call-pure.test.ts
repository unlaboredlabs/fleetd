import { expect, test } from "bun:test";
import { uuidFrom } from "../src/hub/executor/ids.ts";
import { launchCall, oldNodeLaunch } from "../src/hub/executor/launch_call.ts";

const input = { projectId: "p", prompt: "Do it.", profile: "high", runtimeMode: "full-access", clientRequestId: "r1" } as const;
const got = { title: "Do it", runner: "claude", rules: { allow: ["Bash"], deny: ["WebFetch"] }, skills: [], prompt: "Do it." } as never;

test("the worker receives the exact hosted size and fresh flag, with reuse left on by default", () => {
  const size = { cpu: 8, memGb: 16 };
  expect(launchCall("devbox", input, { size, fresh: true }, got)).toMatchObject({ size, fresh: true });
  expect(launchCall("devbox", input, { size }, got)).not.toHaveProperty("fresh");
});

test("a launch's call names its session and run from the request, so a retry is the same session", () => {
  const call = launchCall("m1", input, {}, got);
  expect(call.sessionId).toBe(uuidFrom("session\nm1\nr1"));
  expect(call.runId).toBe(uuidFrom("run\nm1\nr1"));
  expect(call).toMatchObject({ projectId: "p", title: "Do it", runner: "claude", profile: "high", workspace: { type: "root" }, role: "plain" });
  expect(call.exactReview).toBeUndefined();
  expect(call.steer).toBeUndefined();
  const steer = { id: "S2", riders: ["S1"] };
  const task = { taskId: "child", attempt: 2, parentTaskId: "parent" };
  expect(launchCall("devbox", input, { task }, got).task).toEqual(task);
  expect(launchCall("m1", input, { steer }, got)).toMatchObject({ sessionId: call.sessionId, runId: call.runId, steer });
  expect(launchCall("m1", input, { exactReview: true, model: ["chosen", "high"] }, got)).toMatchObject({ exactReview: true, model: "chosen", effort: "high" });
  expect(call.allowedTools).toEqual(["Bash"]);
  expect(call.disallowedTools).toEqual(["WebFetch"]);
  expect(launchCall("m1", input, {}, got)).toEqual(call);
});

test("a launch carries its pick's speed: Fast, and Ultrafast with Fast beside it for nodes from before it", () => {
  const at = (chosen: object, options: object = {}) => {
    const call = launchCall("m1", input, options, { ...(got as object), chosen: { profile: "p", model: "gpt-6.2-sol", effort: "high", ...chosen } } as never);
    return [call.fast, call.ultrafast];
  };
  expect(at({ fast: false })).toEqual([undefined, undefined]);
  expect(at({ fast: true })).toEqual([true, undefined]);
  expect(at({ fast: false, ultrafast: true })).toEqual([true, true]);
  // On the workspace's key, Ultrafast; on a person's ChatGPT sign-in, Fast.
  expect(at({ fast: false, ultrafast: true }, { modelAccount: { provider: "openai", account: { kind: "hub" } } })).toEqual([true, true]);
  expect(at({ fast: false, ultrafast: true }, { modelAccount: { provider: "openai", account: { kind: "person", personId: "p_1" } } })).toEqual([true, undefined]);
  // A launch on a model of its own (the approval checker's) runs at Standard, whatever the pick's speed.
  expect(at({ fast: true }, { model: ["gpt-6.3-astra", "low"] })).toEqual([undefined, undefined]);
  expect(at({ fast: false, ultrafast: true }, { model: ["gpt-6.2-sol", "high"] })).toEqual([undefined, undefined]);
  expect(oldNodeLaunch({ profile: "p", model: "gpt-6.2-sol", effort: "high", fast: false, ultrafast: true })).toEqual({ profile: "high", model: "gpt-6.2-sol", effort: "high", fast: false });
});

test("only an order's session is launched as one that only reads its repos", () => {
  expect(launchCall("devbox", input, { orderId: "W1", repoAccess: "read" }, got)).toMatchObject({ orderId: "W1", repoAccess: "read" });
  expect(launchCall("devbox", input, { orderId: "W1" }, got)).not.toHaveProperty("repoAccess");
  expect(launchCall("devbox", input, { repoAccess: "read" }, got)).not.toHaveProperty("repoAccess");
});
