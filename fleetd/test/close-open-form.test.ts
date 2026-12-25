// A lead can't close an order while a secret or sign-in form of it is still open in front of the person
// (src/hub/leads/workstreams.ts): what they are typing is kept, and once the form is filled, skipped or taken back the
// order closes. The merge train's own close and a person's Stop wait for no form.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { approvals } from "../src/hub/approvals/index.ts";
import { registerLeadCalls as registerRequestCalls } from "../src/hub/approvals/lead_calls.ts";
import { stopOrder } from "../src/hub/chat/stop.ts";
import { leadBy, leadCalls, type LeadCaller } from "../src/hub/lead_calls/index.ts";
import { registerLeadCalls as registerOrderCalls } from "../src/hub/leads/calls.ts";
import { leads } from "../src/hub/leads/index.ts";
import { intake } from "../src/hub/leads/workstreams.ts";
import { TRAIN_BY } from "../src/hub/train/service.ts";
import { start as startVault } from "../src/hub/vault/loops.ts";
import { ToolError } from "../src/shared/errors.ts";
import { seal } from "../src/shared/sealed_box.ts";
import { browserSession, M, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";
import { workstream } from "./work-kit.ts";

let k: VaultHub;
const SESSION = "B0123456789abcdef0123456789abcdef";
const lead: LeadCaller = { projectRef: PROJECT, by: leadBy(PROJECT), agent: { kind: "lead" }, threadId: "t-lead", via: M };
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const sealSecret = (value: string) => b64(seal(k.hubPub(), Buffer.from(value)));

beforeEach(async () => {
  k = vaultHub();
  startVault(k.hub);
  await k.v.load();
  registerOrderCalls(k.hub);
  registerRequestCalls(k.hub);
  const a = approvals(k.hub);
  a.deps.nodes.checkSecretSink = async () => undefined;
  a.deps.hub.wakeRequest = async () => {};
  a.deps.hooks.orderRefusal = async (_project, order) =>
    k.hub.db.conn.query("SELECT 1 FROM workstreams WHERE 'W' || n = ? AND state = 'open'").get(order)
      ? undefined
      : `${order} is closed: its agents are done.`;
});
afterEach(() => k.done());

const stateOf = (id: string) => leads(k.hub).records.workstreamGet(id)?.state;
const ask = (input: Record<string, unknown>) =>
  leadCalls(k.hub).handler("request_secret")!(lead, { op: "request_secret", text: "Needed for deploy", ...input } as never) as Promise<{
    requestId: string;
    state: string;
  }>;
const close = (workstreamId: string) =>
  Promise.resolve(leadCalls(k.hub).handler("close")!(lead, { op: "close", workstreamId, why: "Shipped" } as never)).catch((e: unknown) => {
    if (e instanceof ToolError) return { refused: { code: e.code, message: e.message, fix: e.fix } };
    throw e;
  });
const formOpen = (order: string, form: string) => ({
  refused: {
    code: "invalid",
    message: `${order} still has a secret form open in front of the person: ${form}.`,
    fix: "Close it once they fill it in or skip it. If it is no longer needed, take it back with request_withdraw, then close.",
  },
});

test("a lead can't close an order while a secret form of it is open: what the person types is kept, and once it is filled, skipped or taken back the order closes", async () => {
  const order = workstream(k.hub, PROJECT, "Deploy service").workstreamId;
  const skipped = workstream(k.hub, PROJECT, "Publish package").workstreamId;
  const takenBack = workstream(k.hub, PROJECT, "Update cloud").workstreamId;
  const signIn = workstream(k.hub, PROJECT, "Check portal").workstreamId;
  const none = workstream(k.hub, PROJECT, "Tidy docs").workstreamId;

  // An order with no form of its own closes, whatever forms the bot's other orders and the bot itself have open.
  const filled = await ask({ key: "deploy.token", sink: `order:${M}:${order}` });
  await ask({ key: "bot.token", sink: `env:${M}:/srv/p1/.env` });
  expect(await close(none)).toMatchObject({ workstreamId: none, state: "done" });

  // Filled: the close is refused, the value the person then enters lands, and the order closes.
  expect(await close(order)).toEqual(formOpen(order, `${filled.requestId} (deploy.token)`));
  expect(stateOf(order)).toBe("open");
  expect(
    await k.call<{ fingerprint: string }>(k.ownerDevice, "secret_submit", {
      requestId: filled.requestId,
      sealed: sealSecret("dep_test_typed"),
    }),
  ).toMatchObject({ fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
  expect(k.node.orderFiles.get(`p1/${order}`)?.get("DEPLOY_TOKEN")).toBe("dep_test_typed");
  expect(await close(order)).toMatchObject({ workstreamId: order, state: "done", next: expect.stringMatching(/^Closed\./) });

  // Skipped by the person; a form whose value goes to a file of the machine counts as the order it was asked for.
  const skip = await ask({ key: "npm.token", sink: `file:${M}:/srv/p1/npm`, workstreamId: skipped });
  expect(await close(skipped)).toEqual(formOpen(skipped, `${skip.requestId} (npm.token)`));
  await k.call(k.ownerDevice, "sign_in_dismiss", { requestId: skip.requestId });
  expect(approvals(k.hub).get(skip.requestId)?.state).toBe("withdrawn");
  expect(await close(skipped)).toMatchObject({ state: "done" });

  // Taken back by the lead, as the refusal says.
  const back = await ask({ key: "cloud.token", sink: `order:${M}:${takenBack}` });
  expect(await close(takenBack)).toEqual(formOpen(takenBack, `${back.requestId} (cloud.token)`));
  await leadCalls(k.hub).handler("request_withdraw")!(lead, { op: "request_withdraw", requestId: back.requestId } as never);
  expect(approvals(k.hub).get(back.requestId)?.state).toBe("withdrawn");
  expect(await close(takenBack)).toMatchObject({ state: "done" });

  // A sign-in form an agent of the order opened, named as the person sees it.
  k.hub.db.conn
    .query("INSERT INTO tasks (n, machine_id, project_id, workstream_id, state, thread_id, data) VALUES (1, ?, ?, ?, 'running', 't-task-1', ?)")
    .run(M, PROJECT.projectId, signIn, JSON.stringify({ taskId: "T1", projectRef: PROJECT, workstreamId: signIn, state: "running" }));
  browserSession(k, SESSION, PROJECT, { taskId: "T1", threadId: "t-task-1" });
  const taskCaller: LeadCaller = { projectRef: PROJECT, by: "task:T1", agent: { kind: "task", taskId: "T1" }, threadId: "t-task-1", via: M };
  const form = (await leadCalls(k.hub).handler("sign_in_open")!(taskCaller, {
    op: "sign_in_open",
    sessionId: SESSION,
    input: { site: { domain: "example.com", name: "Example" }, username: "#user", password: "#pass", why: "to deploy" },
  } as never)) as { requestId: string; state: string };
  expect(await close(signIn)).toEqual(formOpen(signIn, `${form.requestId} (Sign in to Example)`));
  expect(stateOf(signIn)).toBe("open");
  await k.call(k.ownerDevice, "sign_in_dismiss", { requestId: form.requestId });
  expect(await close(signIn)).toMatchObject({ state: "done" });
});

test("the merge train's own close and a person's Stop wait for no secret form", async () => {
  const trainOrder = workstream(k.hub, PROJECT, "Land PR").workstreamId;
  const stoppedOrder = workstream(k.hub, PROJECT, "Cancel deploy").workstreamId;
  const q1 = await ask({ key: "deploy.token", sink: `order:${M}:${trainOrder}` });
  const q2 = await ask({ key: "deploy.token", sink: `order:${M}:${stoppedOrder}` });
  expect(approvals(k.hub).get(q1.requestId)?.state).toBe("open");
  expect(approvals(k.hub).get(q2.requestId)?.state).toBe("open");

  expect(await intake(k.hub).close(PROJECT, trainOrder, "its PR merged", TRAIN_BY)).toMatchObject({ state: "done" });
  expect(stateOf(trainOrder)).toBe("done");
  expect(approvals(k.hub).get(q1.requestId)?.state).toBe("withdrawn");

  await stopOrder(k.hub, k.ownerDevice, stoppedOrder, "Ada stopped it");
  expect(stateOf(stoppedOrder)).toBe("stopped");
  expect(approvals(k.hub).get(q2.requestId)?.state).toBe("withdrawn");
});
