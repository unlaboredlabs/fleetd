// @vitest-environment happy-dom
// A cloud bot waking (W792): a start its team's billing holds says so, with no Try again.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Activity } from "../../../shared/contracts";
import { AT, liveLane, project } from "../../src/data/fixtures.test-util";
import { leadLaneId } from "../../src/data/selectors";
import { chatScreen, flush, layout } from "./chatScreen.test-util";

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

it("a start its team's billing holds says so plainly, with no Try again: no try fixes it", async () => {
  layout();
  const n = await mount();
  await n.lead({ kind: "starting", text: "…", step: "box", startedAt: AT, failed: { reason: "This workspace reached its spend cap" } });
  expect(wake()?.dataset["wake"]).toBe("held");
  expect(wake()?.textContent).toContain("The lead can’t start now: this workspace reached its spend cap.");
  expect(wake()?.textContent).not.toContain("Couldn’t wake up");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent.startsWith("Try again"))).toBe(false);
});
