// Steering: a person's words to a running agent, with receipts.
import { expect, test } from "bun:test";
import { registerAll } from "../src/hub/serve/areas.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { leads } from "../src/hub/leads/index.ts";
import { type SendOpts, WriteQueue } from "../src/hub/queue/index.ts";
import { onReceipt, RECEIPT_GRACE_MS, sweep } from "../src/hub/steer/index.ts";
import { Inputs } from "../src/node/sessions/inputs.ts";
import { get, insert } from "../src/hub/steer/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { events } from "../src/hub/store/events.ts";
import { caller, PROJECT, testHub } from "./hub-helpers.ts";

const tools = new Registry();
registerAll(tools);
const person = caller("operate", true);

function setup() {
  const t = testHub();
  const { workstream } = leads(t.hub).records.workstreamCreate({ projectRef: PROJECT, title: "Dark mode", text: "add dark mode", channel: "app", by: "human", at: "2026-11-08T10:00:00.000Z" });
  leads(t.hub).records.leadPut({ projectRef: PROJECT, threadId: "lead-1", startedAt: "2026-11-08T10:00:00.000Z", sessionGeneration: 1 });
  const sends: [string, string, string | undefined][] = [];
  // The real write queue over a node writer that records what reaches the node.
  const node = { online: true };
  t.hub.area(
    "write_queue",
    (h) =>
      new WriteQueue(h, {
        isConnected: () => node.online,
        awaitLive: () => new Promise<void>(() => {}),
        sendWith: async (_thread, message: string, _crid: string, opts: SendOpts) => {
          sends.push([message, opts.mode ?? "", opts.steer]);
          return {};
        },
      }),
  );
  return { ...t, w: workstream.workstreamId, sends, node };
}

test("a steer to an order's lead goes out once with its receipts, then can't be withdrawn", async () => {
  const { hub, w, sends, done } = setup();
  const input = { target: { workstreamId: w }, text: "use the blue one", mode: "now", clientRequestId: "c1", refs: [{ kind: "file", path: "src/app.css" }] };
  const out = (await tools.call(hub, person, "steer_send", input)) as { output: any };
  expect(out.output).toMatchObject({ id: "S1", stage: "queued", mode: "now", thread: { machineId: "lab-a", threadId: "lead-1" } });
  expect(out.output.next).toContain("steer.delivered");
  expect(sends.length).toBe(1);
  expect(sends[0]?.[0]).toContain("use the blue one");
  expect(sends[0]?.[0]).toContain("References:\n  - `src/app.css`");
  expect(sends[0]?.slice(1)).toEqual(["now", "S1"]);
  // A retried request returns the stored steer and sends nothing.
  expect(((await tools.call(hub, person, "steer_send", input)) as { output: any }).output.id).toBe("S1");
  expect(sends.length).toBe(1);
  const receipt = (stage: string, extra: Record<string, unknown> = {}) =>
    onReceipt(hub, "lab-a", { sessionId: "lead-1", runId: out.output.runId, steerId: "S1", stage, at: "2026-11-08T10:01:00.000Z", ...extra } as never);
  receipt("delivered", { how: "stopped", stoppedTool: "Bash" });
  receipt("queued");
  receipt("acknowledged", { excerpt: "switching to blue" });
  const kinds = events(hub)
    .page(0)
    .events.filter((e) => e.type.startsWith("steer."))
    .map((e) => [e.type, e.summary]);
  expect(kinds).toEqual([
    ["steer.queued", "S1 to the lead of W1: 'use the blue one'"],
    ["steer.delivered", "S1 reached the lead of W1: it stopped `Bash`"],
    ["steer.acknowledged", "the lead of W1 acknowledged S1"],
  ]);
  expect(await tools.call(hub, person, "steer_withdraw", { steerId: "S1" })).toMatchObject({ error: { error: { code: "invalid", message: "S1 was already delivered at 10:01:00." } } });
  expect(await tools.call(hub, caller("operate"), "steer_send", { ...input, clientRequestId: "c2" })).toMatchObject({ error: { error: { code: "forbidden" } } });
  done();
});

test.each([
  ["it isn't known whether the agent got this: the provider is overloaded", "S1 can't be withdrawn: it isn't known whether the agent got this: the provider is overloaded"],
  [undefined, "S1 never reached the agent; there is nothing to withdraw."],
])("a withdrawal says what the steer's last receipt said (%s)", async (reason, message) => {
  const { hub, w, done } = setup();
  const out = (await tools.call(hub, person, "steer_send", { target: { workstreamId: w }, text: "use the blue one", clientRequestId: "c1" })) as { output: any };
  onReceipt(hub, "lab-a", { sessionId: "lead-1", runId: out.output.runId, steerId: "S1", stage: "failed", at: "2026-11-08T10:01:00.000Z", ...(reason ? { reason } : {}) } as never);
  expect(await tools.call(hub, person, "steer_withdraw", { steerId: "S1" })).toMatchObject({ error: { error: { code: "invalid", message } } });
  done();
});

test("a steer nobody acknowledged closes on the sweep; another device can't withdraw it", async () => {
  const { hub, clock, w, done } = setup();
  const out = (await tools.call(hub, person, "steer_send", { target: { workstreamId: w }, text: "stop", clientRequestId: "c1" })) as { output: any };
  expect(await tools.call(hub, { ...person, keyId: "key_other" }, "steer_withdraw", { steerId: out.output.id })).toMatchObject({ error: { error: { code: "forbidden" } } });
  expect(sweep(hub)).toBe(0);
  clock.ms += RECEIPT_GRACE_MS;
  expect(sweep(hub)).toBe(1);
  const last = events(hub).page(0).events.at(-1);
  expect(last).toMatchObject({ type: "steer.failed", data: { reason: "lab-a's node lost it before the agent took it in: it restarted, or is older than this workspace" } });
  done();
});

test("a steer to an offline machine waits in the write queue, and withdrawing it drops it there", async () => {
  const { hub, w, sends, node, done } = setup();
  node.online = false;
  const input = { target: { workstreamId: w }, text: "hold on", mode: "queue", clientRequestId: "c9" };
  const out = (await tools.call(hub, person, "steer_send", input)) as { output: any };
  expect(out.output.detail).toStartWith("waiting for lab-a (until ");
  expect(sends.length).toBe(0);
  expect(sweep(hub)).toBe(0);
  const back = (await tools.call(hub, person, "steer_withdraw", { steerId: out.output.id })) as { output: any };
  expect(back.output.stage).toBe("withdrawn");
  done();
});

test("the sweep leaves a queued input the node kept through host loss for its recovery receipt", () => {
  const { hub, clock, done } = testHub();
  const thread = { machineId: PROJECT.machineId, threadId: "linked" };
  try {
    const { steer } = insert(hub.db, {
      steer: { id: "S1", target: { taskId: "T1" }, by: { kind: "lead" }, workstreamId: "W1", text: "answer 42", thread, runId: "queued", stage: "queued", mode: "queue", queuedAt: new Date(clock.ms).toISOString() },
      taskId: "T1", by: "lead", queuedMs: clock.ms, request: "example",
    });
    const status = (status: string) => store(hub).threadUpsert({ thread: { ...thread, projectId: PROJECT.projectId, status, lastProgressAt: new Date(clock.ms).toISOString() } as never });
    const node = new Inputs(thread.threadId, (r) => onReceipt(hub, thread.machineId, r));
    node.accept(steer.runId, [steer.id], true);
    status("waiting");
    clock.ms += RECEIPT_GRACE_MS + 5000;
    expect(sweep(hub)).toBe(0);
    node.hold(steer.runId);
    node.ended(steer.runId, false);
    status("failed");
    clock.ms += RECEIPT_GRACE_MS + 5000;
    expect(sweep(hub)).toBe(0);
    expect(get(hub.db, steer.id)?.steer).toMatchObject({ stage: "queued", held: true });
    status("running");
    node.accept("recover");
    node.hand("recover", node.held);
    node.started("recover", "recover", true);
    node.seen(["recover"]);
    node.text("recover", "m", "ok: answer 42");
    node.ended("recover", true);
    const final = get(hub.db, steer.id)?.steer;
    expect(final).toMatchObject({ stage: "acknowledged", runId: "queued", ackExcerpt: "ok: answer 42" });
    expect(final?.held).toBeUndefined();
  } finally {
    done();
  }
});
