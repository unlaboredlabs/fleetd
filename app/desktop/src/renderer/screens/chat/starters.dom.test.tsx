// @vitest-environment happy-dom
// A new bot's first minutes: what to say first stays in front until someone writes, and no model connected is said once.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Activity, ProjectSummary } from "../../../shared/contracts";
import { leadLaneId } from "../../../shared/turnWords";
import { AT, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { ChatScreen } from "./ChatScreen";
import { NO_REPO_STARTERS, STARTERS } from "./EmptyChat";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const dom = domRoot({
  before: () => {
    window.localStorage.clear();
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 400 });
  },
});
const line = (seq: number, author: "human" | "lead", text: string) => ({ messageId: `m${String(seq)}`, projectRef: project, seq, author, state: "final", text, createdAt: AT });
const HELLO = line(1, "lead", "Hi, I'm Storefront. What shall we start with?");
const shop = { repoId: "R1", name: "shop", checkout: project, repoKey: "github.com/acme/shop" };

const open = async (messages: ReturnType<typeof line>[], more: Partial<ProjectSummary> = {}, status: Record<string, unknown> = {}, starting?: Extract<Activity, { kind: "starting" }>) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  const { hub, push } = fakeHub((tool) => {
    if (tool === "chat_history") return ok({ messages, moreBefore: false, moreAfter: false, state: { projectRef: project, lastSeq: messages.length, needsYou: false, leadWorking: starting !== undefined } });
    if (tool === "orders_board") return ok({ orders: [] });
    if (tool === "status_get") return ok({ rows: [{ projectRef: project, title: "storefront", asOf: AT, agentsRunning: 0, state: "idle", ...status }] });
    return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  });
  const layer = createDataLayer(hub);
  await dom.render(
    <UiProvider>
      <DataProvider layer={layer}>
        <AppFrame topBar={<TopBar />}>
          <ChatScreen project={project} active />
        </AppFrame>
      </DataProvider>
    </UiProvider>,
  );
  const snap = snapshot(1);
  if (snap.t !== "snapshot") throw new Error("expected a snapshot");
  act(() => {
    push(live());
    push({ ...snap, snapshot: { ...snap.snapshot, projects: snap.snapshot.projects.map((p) => ({ ...p, ...more })) } });
    if (starting !== undefined) {
      push({ ...snap, snapshot: { ...snap.snapshot, projects: snap.snapshot.projects.map((p) => ({ ...p, ...more })), chats: [{ projectRef: project, lastSeq: 0, needsYou: false, leadWorking: true }] } });
      push({ t: "live", frame: { at: AT, full: true, lanes: [liveLane(leadLaneId(project), "working", { activity: { activity: starting, since: AT } })] } });
    }
    layer.chat.open(projectKey(project));
  });
  for (let i = 0; i < 8; i++) await settle();
};
const offered = () => [...dom.host.querySelectorAll("button")].map((b) => b.textContent).filter((t) => ([...STARTERS, ...NO_REPO_STARTERS] as readonly string[]).includes(t));

it("offers what to say first in the empty chat, and still under the bot's hello", async () => {
  await open([]);
  expect(offered()).toEqual([...NO_REPO_STARTERS]);
  dom.remount();
  await open([HELLO]);
  expect(dom.host.textContent).toContain("What shall we start with?");
  expect(offered()).toEqual([...NO_REPO_STARTERS]);
});

it("takes them away once someone wrote", async () => {
  await open([HELLO, line(2, "human", "Plan the launch")]);
  expect(dom.host.textContent).toContain("Plan the launch");
  expect(offered()).toEqual([]);
});

it("asks about code only for a bot with a repo, outside Simple view", async () => {
  await open([], { repos: [shop] });
  expect(offered()).toEqual([...STARTERS]);
  dom.remount();
  await open([], { repos: [shop], simpleMode: true });
  expect(offered()).toEqual([...NO_REPO_STARTERS]);
});

it("says once, and calmly, that a model is to be connected", async () => {
  await open([], {}, { state: "blocked", blockedReason: "No model is connected", blockedFix: "connect_model" });
  expect(dom.host.textContent).toContain("Connect a model");
  expect(dom.host.textContent).not.toContain("Blocked");
  expect(dom.host.textContent).not.toContain("No model is connected");
});

it("says why its lead couldn't start and what to ask it, never that it still reads the repo", async () => {
  await open([], { repos: [shop] }, {}, { kind: "starting", text: "", startedAt: AT });
  expect(dom.host.textContent).toMatch(/Reading [^.]*…/u);
  dom.remount();
  const later = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
  await open([], { repos: [shop] }, {}, { kind: "starting", text: "", startedAt: AT, failed: { reason: "fleetd's computers are at capacity", retryAt: later(50), freeAt: later(50) } });
  expect(dom.host.textContent).not.toContain("Reading ");
  expect(dom.host.textContent).toContain("Couldn’t start. fleetd's computers are at capacity; they start again at ");
  expect([...dom.host.querySelectorAll("button")].map((b) => b.textContent)).toContain("Try again");
  expect(offered()).toEqual([...STARTERS]);
});
