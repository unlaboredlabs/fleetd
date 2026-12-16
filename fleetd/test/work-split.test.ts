import { expect, test } from "bun:test";
import { callOf } from "../src/cli/agent_mcp/index.ts";
import { decodeFrame } from "../src/hub/lead_calls/decode.ts";
import { leadCall } from "../src/hub/tasks/calls.ts";
import { planSplit, splitFallback } from "../src/hub/work/split.ts";
import { P, tasksKit } from "./tasks-kit.ts";
import { AT } from "./work-kit.ts";

const proposal = {
  independent: 20, integration: 2, probability: 0.1, repair: 10,
  seam: "GET /v2 returns an array", requires: "v1 types", accept: "client tests",
  partner: { title: "Service", paths: ["service/**"], prompt: "Add the route", requires: "router", accept: "route tests" },
};
const input = { workstreamId: "W1", kind: "write", title: "Client", paths: ["client/**"], prompt: "Use v2", split: JSON.stringify(proposal) };

test("break-even, overlapping scopes and disabled dispatch keep both briefs with one writer", () => {
  for (const plan of [
    planSplit({ ...input, split: JSON.stringify({ ...proposal, independent: 6 }) }, true),
    planSplit({ ...input, paths: ["service/test.ts"] }, true),
    planSplit({ ...input, paths: ["service/api/*"] }, true),
    planSplit(input, false),
  ]) {
    expect(plan.partner).toBeUndefined();
    expect(plan.paths).toContain("service/**");
    expect(plan.prompt).toContain("Use v2");
    expect(plan.prompt).toContain("Add the route");
    expect(plan.prompt).toContain("route tests");
  }
  expect(() => planSplit({ ...input, split: JSON.stringify({ ...proposal, probability: -1 }) }, true)).toThrow("Invalid split");
});

test("one lead call gives the owner and patch writer private branches; scope drift stops the latter with a handoff", async () => {
  const { hub, t: tasks, ports, lead } = tasksKit();
  hub.db.conn.query("INSERT INTO project_env VALUES (?,?, 'SPEED_SPLIT_WORK','plain','1',NULL,1,?)").run(P.machineId, P.projectId, AT);
  const sent = callOf("lead", "spawn_agent", input);
  const call = decodeFrame({ id: "split", cwd: "/work", call: sent as typeof sent & { op: "task_spawn" } }).call;
  const reply = await leadCall(hub, tasks, { ...lead, agent: { kind: "lead" } }, call);
  await tasks.startsRecorded();
  const owner = tasks.get("T1")!;
  const partner = tasks.get("T2")!;
  expect(reply.task).toMatchObject({ taskId: owner.taskId, paths: ["client/**"] });
  expect(reply.next).toContain("T2 hands off to T1");
  expect(partner).toMatchObject({ state: "running", integrationOwner: owner.taskId, paths: ["service/**"] });
  expect(partner.branch).not.toEqual(owner.branch);
  expect(owner.prompt).toContain(proposal.seam);
  expect(partner.prompt).toContain(proposal.seam);
  expect(ports.launches.find(({ request }) => request.worktree?.branch === partner.branch)?.request.systemPrompt).toContain("git diff --cached --binary HEAD");
  const retry = await leadCall(hub, tasks, { ...lead, agent: { kind: "lead" } }, call);
  expect(retry.task).toMatchObject({ taskId: owner.taskId });
  expect(ports.launches).toHaveLength(2);
  expect(splitFallback(partner, ["service/api.ts"], owner, ["client/ui.ts"])).toBeUndefined();
  expect(splitFallback(partner, ["common.ts"], owner, [])).toContain("Stop:");
  expect(splitFallback(partner, [], owner, ["service/api.ts"])).toContain("Stop:");
  ports.changesOf = { paths: ["service/api.ts"] };
  expect(await tasks.changing(partner, true)).toContain("Hand off all partial work now");
});
