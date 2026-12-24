// @vitest-environment happy-dom
// A screen whose bot waits for the person keeps its card, with Take over, until they hand it back. Once a person had
// taken it, the chat opened again showed no card and no way back in, while the bot still waited.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { BrowserSession } from "../../../shared/contracts";
import { AT, project } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { button, click, domRoot, fakeHub, LIVE, settle } from "../dom.test-util";
import { ScreenCard } from "./ScreenCard";
import { chatScreens } from "./screenRows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "darwin", fixture: null }));

const root = domRoot({ after: () => { window.location.hash = ""; } });
const asked = { at: AT, reason: "Press the bank's check" };
const row = (over: Partial<BrowserSession>): BrowserSession => ({
  sessionId: "s1", projectRef: project, threadId: "lead", purpose: "Pay the invoice", state: "live", control: "agent", startedAt: AT, ...over,
} as BrowserSession);
const shown = (over: Partial<BrowserSession>) => chatScreens([row(over)]).length;

it("has a card from the ask until the hand back, taken over or not", () => {
  expect(shown({ takeoverReason: asked.reason, asked })).toBe(1);
  expect(shown({ control: "human", asked })).toBe(1);
  expect(shown({ control: "handing_back", asked })).toBe(0);
  expect(shown({ asked })).toBe(0);
  // Taken over with nobody asking, or the person's own screen: no bot waits.
  expect(shown({ control: "human" })).toBe(0);
  expect(shown({ control: "human", asked, openedBy: { personId: "ada", name: "Ada" } })).toBe(0);
  expect(shown({ state: "recorded", control: "human", asked })).toBe(0);
});

it("offers Take over in a chat opened again after the person took it, and says so while the screen is open", async () => {
  const { hub, calls, push } = fakeHub((tool) => {
    const now = row({ control: "human", asked });
    return Promise.resolve({ ok: true, output: tool === "browser_sessions" ? { sessions: [now] } : tool === "browser_control" ? { session: now } : {} });
  });
  const layer = createDataLayer(hub);
  await root.render(<DataProvider layer={layer}><ScreenCard project={project} sessionId="s1" /></DataProvider>);
  await act(async () => {
    push(LIVE);
    push({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects: [] } } as never);
    layer.store.setState({ features: ["browser_sessions"] });
    await Promise.resolve();
  });
  for (let i = 0; i < 5; i++) await settle();
  expect(calls.map((c) => c.tool)).toContain("browser_sessions");
  expect(root.host.textContent).toContain(asked.reason);
  await click(button("Take over"));
  expect(calls.filter((c) => c.tool === "browser_control").map((c) => c.input)).toEqual([expect.objectContaining({ sessionId: "s1", control: "human" })]);
  await settle();
  expect(window.location.hash).toContain("s1");
  expect(root.host.textContent).toContain("You’re in control");
  expect([...root.host.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Take over");
});
