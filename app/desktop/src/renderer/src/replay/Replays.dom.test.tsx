// @vitest-environment happy-dom
// The question about masked replays and its answer: asked once, only where fleetd's cloud lets usage be shared, and a no
// holds at once. The recorder is a stand-in here; perf/replay.ts runs the real one in the built app.
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { button, click, domRoot, fakeHub, settle } from "../../screens/dom.test-util";
import type { HubView } from "../data/hubs";
import { createDataLayer } from "../data/queries";
import { DataProvider } from "../data/react";
import { Replays, useReplays } from "./Replays";
import type { ReplayScreen } from "./recorder";

const stop = vi.fn();
const recordScreen = vi.hoisted(() => vi.fn());
vi.mock("./recorder", () => ({ recordScreen }));
const replay = vi.fn();
const dom = domRoot({ after: () => {
  localStorage.clear();
  vi.unstubAllGlobals();
} });
beforeEach(() => {
  recordScreen.mockReset().mockReturnValue({ stop });
  replay.mockReset().mockResolvedValue(true);
  stop.mockReset();
  vi.stubGlobal("fleetd", { app: { replay } });
});

const CHAT = "devbox/bot";
const workspace = (start: { answer?: "no" | "yes"; cloud?: boolean; grant?: boolean; refuses?: boolean } = {}) => {
  let { answer } = start;
  const { hub, calls } = fakeHub((tool, input) => {
    if (start.refuses === true && tool === "replay_answer_set") return Promise.resolve({ ok: false, error: { code: "UNAVAILABLE", message: "down" } } as never);
    if (tool === "replay_answer_set") answer = (input as { answer: "no" | "yes" }).answer;
    return Promise.resolve({ ok: true, output: answer === undefined ? {} : { answer } } as never);
  });
  const layer = createDataLayer(hub);
  const open = (items: unknown[], needsYou = items.length > 0) => layer.store.setState({ fresh: true, chatStates: { [CHAT]: { openItems: items, needsYou } } as never });
  layer.store.setState({ hub: { phase: "live", hub: "https://workspace.example", protocol: 1, ...(start.grant === false ? {} : { analytics: {
    host: "https://eu.i.posthog.com", token: `phc_${"0".repeat(44)}`,
    distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002",
  } }) } });
  open([]);
  const view: HubView = { id: "one", label: "Example", layer, ...(start.cloud === false ? {} : { cloud: true as const }) };
  return { view, calls, open, answer: () => answer };
};
function Row({ hub }: { hub: HubView }) {
  const { available, on, choose } = useReplays(hub);
  return available ? <button onClick={() => void choose(on ? "no" : "yes")}>{on ? "Stop" : "Start"}</button> : null;
}
const show = async (hub: HubView, screen: ReplayScreen | null = "chat") => {
  act(() => dom.root.render(<DataProvider layer={hub.layer}><Replays hub={hub} screen={screen} chat={screen === "chat" ? CHAT : null} /><Row hub={hub} /></DataProvider>));
  await settle();
  await settle();
};
const question = () => dom.host.querySelector('[data-banner="replays"]');

it("asks on a clear chat alone, with two answers that look the same, and records nothing meanwhile", async () => {
  const { view, open } = workspace();
  await show(view, "factory");
  expect(question()).toBeNull();
  open([{}]);
  await show(view);
  expect(question()).toBeNull();
  act(() => open([]));
  const answers = [...(question()?.querySelectorAll("button") ?? [])];
  expect(answers.map((b) => b.textContent)).toEqual(["No thanks", "Allow"]);
  expect(answers[0]?.className).toBe(answers[1]?.className);
  expect(replay).not.toHaveBeenCalled();
  expect(recordScreen).not.toHaveBeenCalled();
});

it("neither asks in nor records a chat whose bot asked something in words, without a card", async () => {
  const { view, open } = workspace();
  open([], true);
  await show(view);
  expect(question()).toBeNull();
  act(() => open([]));
  await click(button("Allow"));
  await settle();
  expect(recordScreen).toHaveBeenCalledTimes(1);
  act(() => open([], true));
  expect(stop).toHaveBeenCalledTimes(1);
  dom.remount();
  await show(view);
  expect(recordScreen).toHaveBeenCalledTimes(1);
});

it("keeps a no in the workspace and never asks or records again", async () => {
  const { view, answer } = workspace();
  await show(view);
  await click(button("No thanks"));
  expect(answer()).toBe("no");
  expect(question()).toBeNull();
  dom.remount();
  await show(view);
  expect(question()).toBeNull();
  expect(recordScreen).not.toHaveBeenCalled();
});

it("records the listed screens after a yes, not a chat with something open, and Stop ends it at once", async () => {
  const { view, open, answer } = workspace();
  await show(view);
  await click(button("Allow"));
  await settle();
  expect(answer()).toBe("yes");
  expect(recordScreen).toHaveBeenLastCalledWith("chat", expect.any(String), expect.any(Function));
  act(() => open([{}]));
  expect(stop).toHaveBeenCalledTimes(1);
  await show(view, null);
  expect(recordScreen).toHaveBeenCalledTimes(1);
  await show(view, "settings/general");
  expect(recordScreen).toHaveBeenCalledTimes(2);
  stop.mockClear();
  act(() => {
    button("Stop").click();
    // A flush can run before React sees the new answer.
    expect(stop).toHaveBeenCalledWith(true);
    expect(replay).toHaveBeenLastCalledWith("one", null);
  });
  await settle();
  expect(answer()).toBe("no");
});

it("holds a no the workspace couldn't take, in this tab, the next and another one open", async () => {
  const { view } = workspace({ answer: "yes", refuses: true });
  await show(view);
  expect(recordScreen).toHaveBeenCalledTimes(1);
  await click(button("Stop"));
  expect(stop).toHaveBeenCalledWith(true);
  dom.remount();
  const again = workspace({ answer: "yes" });
  await show(again.view);
  expect(recordScreen).toHaveBeenCalledTimes(1);
  expect(question()).toBeNull();
  localStorage.clear();
  dom.remount();
  const other = workspace({ answer: "yes" });
  await show(other.view);
  expect(recordScreen).toHaveBeenCalledTimes(2);
  act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "fleetd.replays.stopped.one", newValue: "1" })));
  await settle();
  expect(button("Start")).toBeTruthy();
});

it("records nothing when the workspace couldn't take a yes, and asks again", async () => {
  const { view } = workspace({ refuses: true });
  await show(view);
  await click(button("Allow"));
  expect(recordScreen).not.toHaveBeenCalled();
  expect(replay).not.toHaveBeenCalled();
  expect(question()).not.toBeNull();
});

it("asks nothing, shows nothing and calls nothing on a self-hosted workspace, or with usage off", async () => {
  for (const start of [{ cloud: false }, { grant: false }]) {
    const { view, calls } = workspace({ answer: "yes", ...start });
    await show(view);
    expect(dom.host.textContent).toBe("");
    expect(calls.filter((c) => c.tool.startsWith("replay_"))).toEqual([]);
    dom.remount();
  }
  localStorage.setItem("fleetd.analytics.off", "1");
  const { view, calls } = workspace({ answer: "yes" });
  await show(view);
  expect(question()).toBeNull();
  expect(calls.filter((c) => c.tool.startsWith("replay_"))).toEqual([]);
  expect(replay).not.toHaveBeenCalled();
});
