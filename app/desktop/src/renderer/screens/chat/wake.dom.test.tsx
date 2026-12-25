// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { ProjectRef, RawCall } from "../../../shared/contracts";
import { emptyChat } from "../../src/data/chat";
import { AT, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { leadLaneId } from "../../src/data/selectors";
import { projectKey } from "../../src/data/store";
import { loadStepWords } from "../../src/stepWords";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { preloadRecentSteps, WakeRow } from "./WakeRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const ASK = { messageId: "m1", projectRef: project, seq: 1, author: "human", state: "final", text: "Why is checkout slow on phones?", createdAt: AT };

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

type Answer = Awaited<ReturnType<RawCall>>;
async function openSteps(answer: (tool: string, input: unknown) => Answer | Promise<Answer>) {
  await Promise.all([loadStepWords(), preloadRecentSteps()]);
  const me = { personId: "p_owner", name: "Sam", role: "owner", createdAt: at(0) };
  const { hub, push } = fakeHub(() => Promise.resolve(ok({})));
  const call = vi.fn<RawCall>((tool, input) => {
    if (tool === "agents_list" || tool === "agent_work") return Promise.resolve(answer(tool, input));
    if (tool === "hub_info") return Promise.resolve(ok({ version: "0.9.0", protocol: 1, busy: [], admin: me.role === "owner", people: 3, me: { ...me } }));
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
  await update(() => row.host.querySelector<HTMLButtonElement>("[aria-label='The bot’s steps this turn']")?.click());
  const thinking = (seconds: number, sparkAt?: number) => {
    const since = at(seconds);
    const activity = { activity: { kind: "thinking" as const }, since };
    const pulse = sparkAt === undefined ? {} : { spark: { endAt: at(sparkAt), samples: [16] } };
    push({ t: "live", frame: { at: since, full: true, lanes: [liveLane(laneId, "working", { activity, ...pulse })] } });
  };
  return { push, call, state, layer, thinking, render, me };
}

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

it("shimmers the words the bot is at, and shows no time in the row", async () => {
  const { push } = await openSteps(() => agents());
  const said = () => row.host.querySelector("[data-wake]")?.textContent;
  expect(row.host.querySelector("[data-shimmer]")?.textContent).toBe("Thinking");
  expect(said()).toBe("Thinking");
  await update(() => push({ t: "live", frame: { at: at(90), full: true, lanes: [liveLane(laneId, "working", { activity: { activity: { kind: "edit", path: "src/index.html" }, since: at(90) } })] } }));
  // The words before are held a moment, then leave beside the new.
  const shimmers = () => [...row.host.querySelectorAll("[data-shimmer]")].map((x) => x.textContent);
  await vi.waitFor(async () => {
    await settle();
    expect(shimmers()).toContain("Editing index.html");
  }, { timeout: 4000 });
  expect(said()).not.toMatch(/\d|·/u);
});

it("says a warning whole, on as many lines as it takes: it ends with what to do", async () => {
  const { layer, state } = await openSteps(() => agents());
  const label = "Your message didn't reach the lead: This bot is set to run only on its own machine, which was removed. An owner or admin turns off \"Use only this bot's machine\".";
  await update(() => layer.store.setState({
    chatStates: { [projectKey(project)]: { ...state, leadWorking: false, waitEndedNotice: { at: at(5), label, tone: "warning" } } },
  }));
  const line = await vi.waitFor(async () => {
    await settle();
    const shown = row.host.querySelector('[data-wake="activity"]')?.lastElementChild;
    expect(shown?.textContent).toBe(label);
    return shown;
  }, { timeout: 4000 });
  // The box that lets a passing word give way to the next keeps it to one line, cut at the chat's width.
  expect(line?.children).toHaveLength(0);
});

it("says a stop whole, over the wait for a reply, with the way to its settings for who can end it", async () => {
  const { layer, state, me } = await openSteps(() => agents());
  const label = "Stopped: Claude key is out of credit. Add credit to it, or pick another model. It goes on by itself then.";
  const stop = { why: "credit" as const, provider: "Claude", line: "Claude key is out of credit" };
  const own = { ...stop, person: "p_member" };
  // Whose own sign-in it is ends that one, and nobody else, an owner neither. A question open beside it changes nothing.
  for (const [personId, admin, stopped, buttons] of [
    ["p_owner", true, stop, ["Open AI & models"]],
    ["p_member", false, stop, []],
    ["p_member", false, own, ["Open AI & models"]],
    ["p_owner", true, own, []],
  ] as const) {
    Object.assign(me, { personId, role: admin ? "owner" : "member" });
    await update(() => void layer.queryClient.invalidateQueries());
    await update(() => layer.store.setState({
      me: personId,
      chatStates: { [projectKey(project)]: { ...state, leadWorking: false, needsYou: true, waitEndedNotice: { at: at(-60), label, tone: "danger", stop: stopped } } },
    }));
    await vi.waitFor(async () => {
      await settle();
      const shown = row.host.querySelector('[data-wake="activity"]');
      expect(shown?.textContent).toContain(label);
      expect([...(shown?.querySelectorAll("button") ?? [])].map((x) => x.textContent)).toEqual(buttons);
    }, { timeout: 4000 });
  }
});
