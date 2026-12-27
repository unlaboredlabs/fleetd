// @vitest-environment happy-dom
// A new bot's first minutes: what to say first stays in front until someone writes, and no model connected is said once.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Activity, ProjectSummary } from "../../../shared/contracts";
import { leadLaneId } from "../../../shared/turnWords";
import { AT, card, lane, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider, HubScope } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { AppFrame, TopBar } from "../../ui/layout/Layout";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { ChatScreen } from "./ChatScreen";
// Loaded once the first chat has shown: here ahead, so no test waits on it.
import "./EmptyChat";
import { NO_REPO_STARTERS, STARTERS } from "./Starters";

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

const open = async (
  messages: ReturnType<typeof line>[],
  more: Partial<ProjectSummary> = {},
  status: Record<string, unknown> = {},
  starting?: Extract<Activity, { kind: "starting" }>,
  cloudMachineOff = false,
  orders: unknown[] = [],
  opts: { role?: "owner" | "member"; chatState?: Record<string, unknown> } = {},
) => {
  const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
  const role = opts.role ?? "owner";
  const { hub, push } = fakeHub((tool) => {
    if (tool === "hub_info") return ok({ version: "0.9.0", protocol: 1, busy: [], admin: role === "owner", me: { personId: "p_aaaaaaaa", name: "Sam", role, createdAt: AT } });
    if (tool === "chat_history") return ok({ messages, moreBefore: false, moreAfter: false, state: { projectRef: project, lastSeq: messages.length, needsYou: false, leadWorking: starting !== undefined, ...opts.chatState } });
    if (tool === "orders_board") return ok({ orders });
    if (tool === "status_get") return ok({ rows: [{ projectRef: project, title: "storefront", asOf: AT, agentsRunning: 0, state: "idle", ...status }] });
    return Promise.resolve({ ok: false as const, error: { code: "not_found", message: `${tool} isn't faked` } });
  });
  const layer = createDataLayer(hub);
  await dom.render(
    <UiProvider>
      <DataProvider layer={layer}>
        <HubScope hub={{ id: layer.hub, label: "acme", layer, ...(cloudMachineOff ? { cloud: true as const } : {}) }}>
          <AppFrame topBar={<TopBar />}>
            <ChatScreen project={project} active />
          </AppFrame>
        </HubScope>
      </DataProvider>
    </UiProvider>,
  );
  const snap = snapshot(1);
  if (snap.t !== "snapshot") throw new Error("expected a snapshot");
  if (cloudMachineOff) snap.snapshot.machines = snap.snapshot.machines.map((m) => ({ ...m, status: "offline" as const }));
  act(() => {
    push(live());
    push({
      ...snap,
      snapshot: {
        ...snap.snapshot,
        projects: snap.snapshot.projects.map((p) => ({ ...p, ...more })),
        ...(opts.chatState === undefined ? {} : { chats: [{ projectRef: project, lastSeq: messages.length, needsYou: false, leadWorking: false, ...opts.chatState }] }),
      },
    });
    if (starting !== undefined) {
      push({ ...snap, snapshot: { ...snap.snapshot, projects: snap.snapshot.projects.map((p) => ({ ...p, ...more })), chats: [{ projectRef: project, lastSeq: 0, needsYou: false, leadWorking: true }] } });
      push({ t: "live", frame: { at: AT, full: true, lanes: [liveLane(leadLaneId(project), "working", { activity: { activity: starting, since: AT } })] } });
    }
    layer.chat.open(projectKey(project));
  });
  for (let i = 0; i < 8; i++) await settle();
  return layer;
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

it("shows a Simple bot's agent over the message box from the moment one is started, and nothing with none", async () => {
  const said = () => dom.host.querySelector("[data-island]")?.textContent;
  await open([HELLO], { simpleMode: true });
  expect(said()).toBeUndefined();
  dom.remount();
  const agent = { ...lane("T1", "starting"), live: { laneId: "T1", status: "starting" as const, activity: { activity: { kind: "starting" as const, text: "Starting its computer" }, since: AT } } };
  await open([HELLO], { simpleMode: true }, {}, undefined, false, [card("W1", { lanes: [agent] })]);
  expect(said()).toBe("1 agentStarting its computer");
});

it("says once, and calmly, that a model is to be connected", async () => {
  await open([], {}, { state: "blocked", blockedReason: "No model is connected", blockedFix: "connect_model" });
  expect(dom.host.textContent).toContain("Connect a model");
  expect(dom.host.textContent).not.toContain("Blocked");
  expect(dom.host.textContent).not.toContain("No model is connected");
});

it("offers Billing, not an offline machine, to a cloud bot that no plan or credits holds", async () => {
  const none = { ok: true, billing: { providedOn: true, notice: null, held: "none", warned: null, credits: { leftCents: 0, capCents: null, capSpentCents: 0, expiring: null } } };
  Object.assign(window.fleetd, { cloud: { billing: () => Promise.resolve(none) } });
  const ways = () => [...dom.host.querySelectorAll("button")].map((b) => b.textContent).filter((t) => ["Billing", "Add a machine", "Open machine"].includes(t));
  await open([], {}, { state: "blocked", blockedReason: "this workspace has no plan or credits", blockedFix: "billing" }, undefined, true);
  expect(dom.host.textContent).toContain("this workspace has no plan or credits");
  expect(ways()).toEqual(["Billing"]);
  dom.remount();
  await open([], {}, { state: "blocked", blockedReason: "devbox is offline", blockedFix: "open_machine" }, undefined, true);
  expect(ways()).toEqual(["Open machine"]);
});

it("says why its lead couldn't start and what to ask it, never that it still reads the repo", async () => {
  await open([], { repos: [shop] }, {}, { kind: "starting", text: "", startedAt: AT });
  expect(dom.host.textContent).toMatch(/Reading [^.]*…/u);
  dom.remount();
  const later = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
  await open([], { repos: [shop] }, {}, { kind: "starting", text: "", startedAt: AT, failed: { reason: "fleetd's computers are at capacity", retryAt: later(50), freeAt: later(50) } });
  expect(dom.host.textContent).not.toContain("Reading ");
  expect(dom.host.textContent).toContain("Waiting for a computer. fleetd's computers are at capacity. It starts by itself once one is free, at ");
  expect([...dom.host.querySelectorAll("button")].map((b) => b.textContent)).toContain("Try again");
  expect(offered()).toEqual([...STARTERS]);
});

it("shows the stopped notice and button in an empty chat, and clears them once the account works", async () => {
  const label = "The workspace's Claude key is out of credit. Add credit in the Anthropic Console (Billing), or use another key or model in Settings › AI & models. The bot goes on by itself once that's done.";
  const stop = { why: "credit" as const, provider: "claude", line: "Claude key is out of credit" };
  const waitEndedNotice = { at: AT, label, tone: "danger" as const, stop };
  const layer = await open([], { simpleMode: true }, {}, undefined, false, [], { role: "owner", chatState: { needsYou: true, waitEndedNotice } });
  expect(dom.host.textContent).toContain(label);
  expect(dom.host.textContent).not.toContain("How can storefront help?");
  expect(offered()).toEqual([]);
  expect([...dom.host.querySelectorAll("button")].map((b) => b.textContent)).toContain("Open AI & models");

  // Once the account works again, the stop notice clears and the empty chat returns to normal.
  act(() => {
    layer.store.setState({ chatStates: { [projectKey(project)]: { projectRef: project, lastSeq: 0, needsYou: false, leadWorking: false } } });
  });
  await settle();
  expect(dom.host.textContent).not.toContain(label);
  expect(dom.host.textContent).toContain("How can storefront help?");
  expect(offered()).toEqual([...NO_REPO_STARTERS]);

  // A member on a workspace key sees the notice without the button to change workspace settings.
  dom.remount();
  await open([], { simpleMode: true }, {}, undefined, false, [], { role: "member", chatState: { needsYou: true, waitEndedNotice } });
  expect(dom.host.textContent).toContain(label);
  expect([...dom.host.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Open AI & models");
});
