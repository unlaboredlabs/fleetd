// @vitest-environment happy-dom
// A cloud bot waking (W792): a start its team's billing holds says so, with no Try again.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Activity, ActivityNow, ProjectRef, RawCall, Spark } from "../../../shared/contracts";
import { emptyChat } from "../../src/data/chat";
import { AT, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { leadLaneId } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import { loadStepWords } from "../../src/stepWords";
import { button, domRoot, fakeHub } from "../dom.test-util";
import { chatScreen, flush, layout } from "./chatScreen.test-util";
import { WakeRow } from "./WakeRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const { host, mount: open } = chatScreen();

const ASK = { messageId: "m1", projectRef: project, seq: 1, author: "human", state: "final", text: "Why is checkout slow on phones?", createdAt: AT };

/** The chat of a cloud bot whose lead's computer starts: you asked, and its lead is at work. */
const mount = async (
  startNow: { ok: true; output: unknown } | { ok: false; error: { code: string; message: string } } = { ok: true, output: { started: true } },
  chatState: Record<string, unknown> = { leadWorking: true },
) => {
  const calls: string[] = [];
  const answers: Readonly<Record<string, unknown>> = {
    status_get: { rows: [{ projectRef: project, title: "storefront", asOf: AT, agentsRunning: 0, state: "working" }] },
    orders_board: { orders: [] },
    chat_history: { messages: [ASK], moreBefore: false, moreAfter: false, state: { projectRef: project, needsYou: false, lastSeq: 1, ...chatState } },
  };
  const send = await open({
    answers,
    call: (tool) => {
      calls.push(tool);
      return tool === "chat_start_now" ? Promise.resolve(startNow as never) : undefined;
    },
  });
  const lead = async (activity: Activity, at = AT) => {
    act(() => send({ t: "live", frame: { at, full: true, lanes: [liveLane(leadLaneId(project), "working", { activity: { activity, since: at } })] } }));
    await flush();
  };
  return { send, calls, lead };
};

const wake = () => host.querySelector<HTMLElement>("[data-wake]");

const row = domRoot();
const steps = () => document.querySelector('[role="dialog"]')?.textContent;
const thread = { machineId: "devbox", threadId: "session" };
const laneId = leadLaneId(project);
const ok = (output: unknown) => ({ ok: true as const, output });
const agents = (threadRef = thread) => ok({ agents: [{ role: "lead", laneId, threadRef }] });
const update = (change: () => void) => act(async () => {
  change();
  await Promise.resolve();
});
const at = (seconds: number) => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const action = (summary: string, seconds = 1) => ({
  id: summary, at: at(seconds), kind: "action", action: { at: at(seconds), kind: "command", status: "completed", summary, failed: false },
});
const failure = { ok: false as const, error: { code: "timeout", message: "The workspace didn’t answer." } };

type Answer = Awaited<ReturnType<RawCall>>;
async function openSteps(answer: (tool: string, input: unknown) => Answer | Promise<Answer>) {
  await loadStepWords();
  const { hub, push } = fakeHub(() => Promise.resolve(ok({})));
  const call = vi.fn<RawCall>((tool, input) => {
    if (tool === "agents_list" || tool === "agent_work") return Promise.resolve(answer(tool, input));
    return Promise.resolve(ok(tool === "status_get" ? { rows: [] } : { orders: [] }));
  });
  const layer = createDataLayer({ ...hub, call });
  const render = (projectRef: ProjectRef) => row.render(
    <DataProvider layer={layer}>
      <WakeRow project={projectRef} writing={false} shown />
    </DataProvider>,
  );
  await render(project);
  const state = { projectRef: project, needsYou: false, lastSeq: 1, leadWorking: true };
  await update(() => {
    push(live());
    push(snapshot(1));
    layer.store.setState({
      chatStates: { [projectKey(project)]: state },
      chats: { [projectKey(project)]: { ...emptyChat, messages: [{ ...ASK, author: "human", state: "final" }] } },
    });
  });
  await update(() => row.host.querySelector<HTMLButtonElement>("[aria-label='The lead’s steps this turn']")?.click());
  const thinking = (seconds: number, sparkAt?: number) => {
    const since = at(seconds);
    const activity = { activity: { kind: "thinking" as const }, since };
    const pulse = sparkAt === undefined ? {} : { spark: { endAt: at(sparkAt), samples: [16] } };
    push({ t: "live", frame: { at: since, full: true, lanes: [liveLane(laneId, "working", { activity, ...pulse })] } });
  };
  return { push, call, state, layer, thinking, render };
}

it("a lead on an offline machine stops reading and retry looks up its new computer", async () => {
  let moved = false;
  const { call } = await openSteps((tool) => {
    if (tool === "agents_list") return agents(moved ? { machineId: "hosted", threadId: "moved" } : thread);
    return moved ? ok({ steps: [], running: true }) : { ok: false, error: { code: "machine_offline", message: "Machine devbox is offline." } };
  });
  expect(call).toHaveBeenCalledWith("agents_list", { projectRef: project }, expect.objectContaining({ timeoutMs: 8_000 }));
  expect(steps()).toContain("Machine devbox is offline.");
  moved = true;
  await update(() => button("Try again").click());
  expect(call).toHaveBeenCalledWith("agent_work", { machineId: "hosted", threadId: "moved", limit: 40 }, expect.objectContaining({ timeoutMs: 8_000 }));
  expect(steps()).toContain("No steps yet");
});

it("coalesces advances while reading, even from Thinking to Thinking, replacing the page without duplicates", async () => {
  const first = Promise.withResolvers<Answer>();
  let reads = 0;
  const page = [action("cat old.ts", -1), action("cat checkout.ts")];
  const { thinking } = await openSteps((tool) => {
    if (tool === "agents_list") return agents();
    if (++reads === 1) return first.promise;
    if (reads === 3) return failure;
    return ok({ steps: [...page, action("pnpm test", 2)], running: true });
  });
  await update(() => { thinking(1); thinking(2); });
  expect(reads).toBe(1);
  await update(() => first.resolve(ok({ steps: page, running: true })));
  expect(reads).toBe(2);
  expect(steps()).not.toContain("old.ts");
  expect(steps()).toContain("checkout.ts");
  expect(steps()).toContain("Ran the tests");
  expect(document.querySelectorAll('[role="dialog"] li')).toHaveLength(2);
  await update(() => thinking(2));
  expect(reads).toBe(2);
  await update(() => thinking(3));
  expect(steps()).toContain("Couldn’t update its steps.");
  expect(steps()).toContain("checkout.ts");
  await update(() => thinking(3, 4));
  expect(steps()).not.toContain("Try again");
  expect(document.querySelectorAll('[role="dialog"] li')).toHaveLength(2);
});

it("recovers on a resumed snapshot even with a lost response and the same activity, ignoring late work", async () => {
  const lost = Promise.withResolvers<Answer>();
  let reads = 0;
  const { push, state } = await openSteps((tool) => {
    if (tool === "agents_list") return agents();
    return ++reads === 1 ? lost.promise : ok({ steps: [action("pnpm test"), action("cat fresh.ts", 3)], running: true });
  });
  const resumed = snapshot(1, true);
  if (resumed.t !== "snapshot") throw new Error("expected a snapshot");
  await update(() => {
    push({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "offline", retryAt: 0 } });
  });
  expect(steps()).toContain("reconnect");
  await update(() => {
    push(live());
    push({ ...resumed, snapshot: { ...resumed.snapshot, chats: [{ ...state, leadIdleAt: at(2) }] } });
  });
  expect(steps()).toContain("fresh.ts");
  expect(steps()).not.toContain("Ran the tests");
  await update(() => lost.resolve(ok({ steps: [action("cat late.ts")], running: true })));
  expect(steps()).not.toContain("late.ts");
  expect(steps()).toContain("fresh.ts");
});

it("a full reconnect during the next request discards the pre-gap turn start on the same thread", async () => {
  const page = [action("cat previous.ts", 4)];
  const { push, layer, state } = await openSteps((tool) => tool === "agents_list" ? agents() : ok({ steps: page, running: true }));
  await update(() => {
    for (const seq of [2, 3]) {
      push({ t: "event", event: { ...project, seq, type: "chat.waiting", at: at(seq), summary: "", data: { ...state, leadWorking: seq === 3 } } });
    }
  });
  expect(steps()).toContain("previous.ts");
  await update(() => push({ t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "offline", retryAt: 0 } }));
  page.push(action("pnpm test", 24));
  const full = snapshot(250);
  if (full.t !== "snapshot") throw new Error("expected a snapshot");
  await update(() => {
    push(live());
    push({ ...full, snapshot: { ...full.snapshot, chats: [{ ...state, lastSeq: 3 }] } });
    const first = { ...ASK, author: "human", state: "final" } as const;
    layer.store.setState({ chats: { [projectKey(project)]: { ...emptyChat, loaded: true, messages: [
      first,
      { ...first, messageId: "m2", author: "lead", seq: 2, createdAt: at(10) },
      { ...first, messageId: "m3", seq: 3, createdAt: at(20) },
    ] } } });
  });
  expect(steps()).toContain("Ran the tests");
  expect(steps()).not.toContain("previous.ts");
  expect(steps()).toContain("0:04");
});

it.each(["pnpm build", "du -h --max-depth=1 ."])("shows an older overlapping command failing while %s keeps running", async (newer) => {
  const modules = import.meta.glob<{ ActivityTracker: new () => {
    apply(event: unknown, now: number): void;
    now(now: number): ActivityNow;
    spark(now: number): Spark;
  } }>("../../../../../../fleetd/src/hub/executor/activity_tracker.ts", { eager: true });
  const [executor] = Object.values(modules);
  if (!executor) throw new Error("missing activity tracker");
  const { ActivityTracker } = executor;
  const tracker = new ActivityTracker();
  tracker.apply({ type: "run", id: "active", status: "running", ordinal: 1 }, Date.parse(AT));
  const item = (command: string, seconds: number, failed = false) => {
    const step = action(command, seconds);
    const status = failed ? "failed" : "running";
    tracker.apply({ type: "item", id: command, runId: "active", kind: { type: "command", command }, status }, Date.parse(step.at));
    return { ...step, action: { ...step.action, status, failed } };
  };
  const page = [item("pnpm test", 1), item(newer, 2)];
  let reads = 0;
  const { push } = await openSteps((tool) => {
    if (tool === "agents_list") return agents();
    reads++;
    return ok({ steps: page, running: true });
  });
  const frame = (seconds: number) => update(() => {
    const now = Date.parse(at(seconds));
    const lane = liveLane(laneId, "working", { activity: tracker.now(now), spark: tracker.spark(now) });
    push({ t: "live", frame: { at: at(seconds), full: true, lanes: [lane] } });
  });
  await frame(4);
  expect(steps()).toContain("Running the tests");
  page[0] = item("pnpm test", 5, true);
  await frame(11);
  expect(steps()).toContain("failed");
  if (newer === "pnpm build") expect(steps()).toContain("Building the app");
  else expect(document.querySelectorAll('[role="dialog"] li')).toHaveLength(1);
  const settled = reads;
  await frame(29);
  expect(reads).toBe(settled);
});

it("keeps a previous turn and a late answer from another chat out of the open list", async () => {
  const other = { ...project, projectId: "checkout" };
  const late = Promise.withResolvers<Answer>();
  let delayed = false;
  const { push, layer, render, state, thinking } = await openSteps((tool, input) => {
    if (tool === "agents_list") {
      const { projectRef } = input as { projectRef: ProjectRef };
      return ok({ agents: [{ role: "lead", laneId: leadLaneId(projectRef), threadRef: { ...thread, threadId: projectRef.projectId } }] });
    }
    if ((input as typeof thread).threadId === other.projectId) return ok({ steps: [action("cat other.ts")], running: true });
    return delayed ? late.promise : ok({ steps: [action("pnpm test"), action("cat next.ts", 4)], running: true });
  });
  expect(steps()).toContain("Ran the tests");
  await update(() => {
    for (const seq of [2, 3]) {
      push({ t: "event", event: { ...project, seq, type: "chat.waiting", at: at(seq), summary: "", data: { ...state, leadWorking: seq === 3 } } });
    }
  });
  expect(steps()).not.toContain("Ran the tests");
  expect(steps()).toContain("next.ts");
  delayed = true;
  await update(() => {
    thinking(5);
    layer.store.setState({
      chatStates: { [projectKey(other)]: { ...state, projectRef: other } },
      chats: { [projectKey(other)]: { ...emptyChat, messages: [{ ...ASK, projectRef: other, author: "human", state: "final" }] } },
    });
  });
  await render(other);
  expect(steps()).toContain("other.ts");
  await update(() => late.resolve(ok({ steps: [action("cat late.ts", 6)], running: true })));
  expect(steps()).toContain("other.ts");
  expect(steps()).not.toContain("late.ts");
});

it("offers retry when the lead lookup times out, then follows a new thread after an empty lookup", async () => {
  let lookups = 0;
  const { thinking } = await openSteps((tool) => {
    if (tool === "agent_work") return ok({ steps: [action("pnpm test")], running: true });
    if (++lookups === 1) return failure;
    return lookups === 2 ? ok({ agents: [] }) : agents();
  });
  expect(steps()).toContain(failure.error.message);
  await update(() => button("Try again").click());
  expect(steps()).toContain("No steps yet");
  await update(() => thinking(2));
  expect(steps()).toContain("Ran the tests");
});

it("a queued account limit opens AI & models directly from the wait in chat history", async () => {
  layout();
  const payerWait = "Waiting for Bo's Google account: at its limit until Wed 15:55 UTC.";
  await open({
    answers: {
      chat_history: {
        messages: [{ ...ASK, delivery: "queued", payerWait }], moreBefore: false, moreAfter: false,
        state: { projectRef: project, needsYou: false, lastSeq: 1, leadWorking: false },
      },
    },
  });
  expect(wake()?.getAttribute("aria-label")).toBe(payerWait);
  await update(() => button("AI & models").click());
  expect(window.location.hash).toBe("#/settings/ai");
});

it("a start its team's billing holds says so plainly, with no Try again: no try fixes it", async () => {
  layout();
  const n = await mount();
  await n.lead({ kind: "starting", text: "…", step: "box", startedAt: AT, failed: { reason: "This workspace reached its spend cap" } });
  expect(wake()?.dataset["wake"]).toBe("held");
  expect(wake()?.textContent).toContain("The lead can’t start now: this workspace reached its spend cap.");
  expect(wake()?.textContent).not.toContain("Couldn’t wake up");
  expect(wake()?.textContent).not.toContain("AI & models");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent.startsWith("Try again"))).toBe(false);
});
