// @vitest-environment happy-dom
// Links opened in a new tab, by a person in two workspaces whose first is the wrong one: every kind of link says its
// workspace, so the same bot opens; an old link that says none opens on the workspace that has its bot, waits for the
// lists it needs, and says so when no workspace has it. Never another bot. With one workspace nothing changes.
import { act, type ReactNode } from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSession, HubEvent, PrRow } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import type { HubEntry } from "../../../shared/hubs";
import { AT, card, lane, live, snapshot } from "../../src/data/fixtures.test-util";
import { createHubSet } from "../../src/data/hubs";
import { HubScope, HubsProvider, useHubs } from "../../src/data/react";
import { RefsContext, UiProvider } from "../../ui";
import { ActivityPane } from "../activity/ActivityPane";
import { MachineList } from "../admin/MachineList";
import { AgentsPane } from "../agents/AgentsPane";
import { OrderView } from "../agents/OrderView";
import { AskedRows } from "../asked/AskedRows";
import { Runs } from "../automations/Runs";
import { DirectSource } from "../chat/FromLabel";
import { MentionLine } from "../chat/MentionLine";
import { ScreenCard } from "../chat/ScreenCard";
import { SkillSavedLine } from "../chat/SkillSaved";
import { InlineText, Message } from "../chat/text";
import { ChecklistPane } from "../checklist/ChecklistPane";
import { domRoot, settle } from "../dom.test-util";
import { PrList } from "../prs/PrList";
import { renderRef } from "../refs/RefChip";
import { SessionRow } from "../sessions/SessionRows";
import { BuiltInPrompts } from "../settings/BotMemory";
import { currentRoute, resetRouteHub, setRouteHubs } from "./navigation";
import { parseHash } from "./routes";
import { Shell } from "./Shell";
import { resetFolded, resetSidebarView } from "./sidebarLayout";

type Answer = (input: unknown) => unknown;

const fake = vi.hoisted(() => {
  const listeners = new Map<string, Set<(frame: unknown) => void>>();
  const answers = new Map<string, (input: unknown) => unknown>();
  const chats: Array<[string, unknown]> = [];
  const done = () => Promise.resolve();
  const of = (id: string) => {
    const held = listeners.get(id) ?? new Set<(frame: unknown) => void>();
    listeners.set(id, held);
    return held;
  };
  vi.stubGlobal("fleetd", {
    platform: "linux",
    fixture: null,
    vibrancy: false,
    hours24: null,
    version: "test",
    softwareCompositing: () => Promise.resolve(false),
    app: {
      onMenuCommand: () => () => undefined,
      onOpen: () => () => undefined,
      notify: () => Promise.resolve(true),
      setBadge: done,
      setMenuState: done,
      presence: () => Promise.resolve(true),
      linkHandler: () => Promise.resolve({ packaged: false, handler: false }),
      logError: done,
    },
    updates: { state: () => new Promise(() => undefined), subscribe: () => () => undefined },
    hubs: { list: () => Promise.resolve([]), subscribe: () => () => undefined, update: () => Promise.resolve({ ok: true }) },
    hub: {
      subscribe: (id: string, listener: (frame: unknown) => void) => {
        of(id).add(listener);
        return () => of(id).delete(listener);
      },
      call: (_id: string, tool: string, input: unknown) => {
        const answer = answers.get(tool);
        if (answer !== undefined) return Promise.resolve({ ok: true, output: answer(input) });
        if (tool === "orders_board") return Promise.resolve({ ok: true, output: { orders: [] } });
        return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't faked` } });
      },
      chat: (id: string, project: unknown) => (chats.push([id, project]), done()),
      focus: done,
      watch: done,
      input: done,
      resync: done,
      retryNow: done,
      cache: { read: () => Promise.resolve(null), write: done },
      forget: done,
    },
    pair: { store: () => Promise.resolve(null), probe: (hub: string) => Promise.resolve({ answers: false, hub }), start: () => new Promise(() => undefined) },
    system: { hostName: () => Promise.resolve("devbox") },
  });
  return { of, answers, chats };
});

/** The wrong one first: a new tab knows no workspace, and falls to it. */
const PERSONAL: HubEntry = { id: "hub", label: "Personal" };
const ACME: HubEntry = { id: "a1b2", label: "Acme" };
const BILLING = { machineId: "laptop", projectId: "billing" };

const send = (id: string, frame: HubFrame) => {
  for (const l of fake.of(id)) l(frame);
};
const listing = (machineId: string, ...bots: string[]): HubFrame => {
  const frame = snapshot(1);
  if (frame.t !== "snapshot") throw new Error("not a snapshot");
  return {
    t: "snapshot",
    snapshot: {
      ...frame.snapshot,
      machines: [{ machineId, name: machineId, nodeVersion: "1", status: "online", lastSeenAt: AT, tags: [] }],
      projects: bots.map((projectId) => ({ machineId, projectId, title: projectId, workspaceRoot: `/srv/${projectId}`, lastActivityAt: AT, threads: { running: 0, waiting: 0, idle: 0, failed: 0 } })),
      chats: bots.map((projectId) => ({ projectRef: { machineId, projectId }, lastSeq: 1, needsYou: false, leadWorking: false })),
    },
  };
};
const personalAnswers = () => act(() => (send("hub", live()), send("hub", listing("devbox", "storefront"))));
const acmeAnswers = () => act(() => (send("a1b2", live()), send("a1b2", listing("laptop", "billing", "ledger"))));

const dom = domRoot({
  before: () => {
    window.localStorage.clear();
    fake.answers.clear();
    fake.chats.length = 0;
    resetSidebarView();
    resetFolded();
    resetRouteHub();
    window.location.hash = "#/";
  },
});

/** Opens `hash` as a new tab does: a window with nothing kept of the one before it, its lists not read yet. */
const newTab = async (hash: string, hubs: HubEntry[] = [PERSONAL, ACME]) => {
  dom.remount();
  resetRouteHub();
  fake.chats.length = 0;
  window.location.hash = hash;
  await dom.render(
    <HubsProvider hubs={createHubSet(window.fleetd, hubs)}>
      <UiProvider>
        <Shell />
      </UiProvider>
    </HubsProvider>,
  );
};

const until = async (done: () => boolean, ms = 3000) => {
  const end = performance.now() + ms;
  while (!done() && performance.now() < end) await act(() => new Promise((r) => setTimeout(r, 5)));
};
const words = () => dom.host.textContent;
/** Every bot a chat was opened for since the tab opened, as `<workspace>:<bot>`. */
const opened = () => [...new Set(fake.chats.flatMap(([at, p]) => (p === null || p === undefined ? [] : [`${at}:${(p as { projectId: string }).projectId}`])))];

beforeAll(async () => {
  await import("../setup/FirstRun");
  await import("../panel/ProjectPanel");
  await import("../panel/panes");
}, 30_000);

describe("every kind of link", () => {
  const session: BrowserSession = { sessionId: "s1", projectRef: BILLING, threadId: "lead", purpose: "Pay the invoice", state: "live", control: "agent", startedAt: AT, takeoverReason: "Press the bank's check", asked: { at: AT, reason: "Press the bank's check" } };
  const pr: PrRow = { repo: "acme/shop", number: 31, title: "Retry a payment", state: "open", url: "https://github.com/acme/shop/pull/31", author: { role: "implementer" }, review: { state: "approved", done: 1, needed: 1 }, checks: { state: "passing", passed: 3, failed: 0, pending: 0 }, updatedAt: AT, createdAt: AT };
  const event = (seq: number, type: HubEvent["type"], data: unknown): HubEvent => ({ seq, at: AT, type, summary: "Merged", ...BILLING, data });
  const order = card("W2", { projectRef: BILLING, title: "Launch", lanes: [{ ...lane("T3", "working"), title: "Check the tax rules" }], prs: [{ repo: "acme/shop", number: 31 }] as never });

  const kinds: ReadonlyArray<readonly [kind: string, node: ReactNode, answers?: Record<string, Answer>]> = [
    [
      "Decisions, and an activity line",
      <ActivityPane key="a" project={BILLING} />,
      { decisions_list: () => ({ decisions: [] }), events_list: () => ({ events: [event(9, "pr.merged", { repo: "acme/shop", prNumber: 31, base: "main" })], more: false }) },
    ],
    ["an agent in the agents list", <AgentsPane key="a" project={BILLING} agent={null} />, { agents_list: () => ({ agents: [{ ...lane("T3", "working"), projectRef: BILLING, updatedAt: AT, createdAt: AT }] }) }],
    ["an order's agents and PRs", <OrderView key="a" project={BILLING} workstreamId="W2" />, { order_get: () => ({ order, doneLanes: [] }) }],
    ["a pull request in the PR list", <PrList key="a" rows={[pr]} more={undefined} train={{ moving: [] } as never} project={BILLING} nowMs={Date.parse(AT)} />],
    ["a checklist item's PR", <ChecklistPane key="a" project={BILLING} />, { checklist_get: () => ({ projectRef: BILLING, items: [{ id: 1, text: "Ship it in #31", state: "doing", updatedAt: AT, link: { pr: "https://github.com/acme/shop/pull/31" } }], updatedAt: AT, truncated: false }) }],
    ["a PR and an artifact in chat text", <Message key="a" project={BILLING} text="See PR #31 and [the plan](artifact:launch-plan)." />],
    ["a PR in a one-line text", <InlineText key="a" project={BILLING} text="Merged PR #31" />],
    ["an agent and an order named in chat text", <Message key="a" project={BILLING} text="T3 is on W2." />],
    ["the bot a message went to", <MentionLine key="a" label="Sent to" bots={[{ ...BILLING, title: "billing", messageId: "m1" }]} enter={{}} />],
    ["the bot a message came from", <DirectSource key="a" origin={{ ...BILLING, title: "billing", messageId: "m1" }} />],
    ["a skill saved in chat", <SkillSavedLine key="a" project={BILLING} saved={{ name: "refunds", created: true, why: "asked twice" } as never} />],
    ["a screen in chat", <ScreenCard key="a" project={BILLING} sessionId="s1" />, { browser_sessions: () => ({ sessions: [session] }) }],
    ["a screen in the panel's list", <SessionRow key="a" list="live" session={{ ...session, id: "s1", agent: { title: "Lead" }, actions: [] } as never} now={Date.parse(AT)} />],
    ["an automation run's message", <Runs key="a" automationId="A1" projectRef={BILLING} />, { automation_runs: () => ({ runs: [{ runId: "r1", at: AT, trigger: "schedule", state: "done", said: "Nothing new today", messageId: "m1" }] }) }],
    ["work asked of another bot", <AskedRows key="a" rows={[{ workstreamId: "W2", title: "Launch", headline: undefined, toTitle: "ledger", at: AT }]} now={Date.parse(AT)} />],
    ["a computer in Settings", <MachineList key="a" />],
    ["a bot's built-in prompts in Settings", <BuiltInPrompts key="a" project={{ kind: "project", ref: BILLING }} />, { prompt_get: () => ({ prompts: [], orphans: [] }) }],
  ];

  const OnAcme = ({ children }: { children: ReactNode }) => {
    const acme = useHubs().find((h) => h.id === "a1b2");
    return acme === undefined ? null : <HubScope hub={acme}>{children}</HubScope>;
  };
  const show = async (node: ReactNode, answers: Record<string, Answer> = {}, hubs = [PERSONAL, ACME]) => {
    for (const [tool, answer] of Object.entries(answers)) fake.answers.set(tool, answer);
    const set = createHubSet(window.fleetd, hubs);
    await dom.render(
      <HubsProvider hubs={set}>
        <UiProvider>
          <RefsContext.Provider value={renderRef}>
            <OnAcme>{node}</OnAcme>
          </RefsContext.Provider>
        </UiProvider>
      </HubsProvider>,
    );
    acmeAnswers();
    act(() => set.getState().hubs.find((h) => h.id === "a1b2")?.layer.store.setState({ features: ["browser_sessions"], orders: { W2: order } }));
    await until(() => links().length > 0, 2000);
  };
  const links = () => [...dom.host.querySelectorAll<HTMLAnchorElement>("a[href^='#/']")].map((a) => a.getAttribute("href") ?? "");
  beforeEach(() => {
    // The lists draw the rows their height has room for.
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    return () => void vi.restoreAllMocks();
  });

  it.each(kinds.map(([kind, node, answers]) => ({ kind, node, answers })))("$kind opens on its own workspace in a new tab", async ({ node, answers }) => {
    await show(node, answers);
    expect(links()).not.toEqual([]);
    setRouteHubs(["hub", "a1b2"]);
    for (const href of links()) {
      // As a new tab reads it, with nothing kept from the tab it was in.
      resetRouteHub();
      window.location.hash = href;
      expect(currentRoute(), href).toMatchObject({ at: "a1b2" });
    }
  });

  it("names no workspace while there is only one", async () => {
    await show(<Message project={BILLING} text="See PR #31." />, {}, [ACME]);
    expect(links().map((l) => parseHash(l).at)).toEqual([undefined]);
  });
});

describe("in the app", () => {
  it("opens the same bot's Decisions in a new tab, and in place on a click", async () => {
    fake.answers.set("decisions_list", () => ({ decisions: [] }));
    fake.answers.set("events_list", () => ({ events: [], more: false }));
    await newTab("#/project/laptop/billing/activity?at=a1b2");
    personalAnswers();
    acmeAnswers();
    const decisions = () => dom.host.querySelector<HTMLAnchorElement>("a[data-decisions]");
    await until(() => decisions() !== null);
    const href = decisions()?.getAttribute("href") ?? "";
    const frame = dom.host.querySelector("[data-screen='shell']");
    act(() => decisions()?.click());
    await until(() => currentRoute().id === "project" && parseHash(window.location.hash).at === "a1b2");
    expect(currentRoute()).toMatchObject({ project: BILLING, panel: { tab: "decisions" }, at: "a1b2" });
    expect(dom.host.querySelector("[data-screen='shell']")).toBe(frame);

    await newTab(href);
    personalAnswers();
    acmeAnswers();
    await settle();
    await settle();
    expect(opened()).toEqual(["a1b2:billing"]);
    expect(currentRoute()).toMatchObject({ project: BILLING, panel: { tab: "decisions" }, at: "a1b2" });
  }, 20_000);

  it("opens an old link on the workspace that has its bot, whichever answers first", async () => {
    await newTab("#/project/laptop/billing/decisions");
    personalAnswers();
    await settle();
    await settle();
    // Acme's list isn't read yet: nothing opens, and after a moment it says what it waits for.
    expect(opened()).toEqual([]);
    expect(window.location.hash).toBe("#/project/laptop/billing/decisions");
    await until(() => words().includes("Waiting for Acme to answer."));
    expect(words()).toContain("Looking for this bot");
    acmeAnswers();
    await until(() => opened().length > 0);
    expect(opened()).toEqual(["a1b2:billing"]);
    expect(window.location.hash).toBe("#/project/laptop/billing/decisions?at=a1b2");
    expect(words()).not.toContain("Looking for this bot");
  });

  it("takes a workspace you no longer have for none", async () => {
    await newTab("#/project/laptop/billing?at=gone");
    personalAnswers();
    acmeAnswers();
    await until(() => opened().length > 0);
    expect(opened()).toEqual(["a1b2:billing"]);
    expect(window.location.hash).toBe("#/project/laptop/billing?at=a1b2");
  });

  it("opens an old link to a bot's settings on the workspace that has the bot", async () => {
    await newTab("#/settings/bot-memory?for=laptop/billing");
    personalAnswers();
    acmeAnswers();
    await until(() => currentRoute().at === "a1b2");
    expect(currentRoute()).toMatchObject({ id: "settings", for: "laptop/billing", at: "a1b2" });
    expect(opened().filter((o) => o.startsWith("hub:"))).toEqual([]);
  });

  it("says so when no workspace has the bot, and opens no other", async () => {
    await newTab("#/project/laptop/invoices");
    personalAnswers();
    acmeAnswers();
    await until(() => words().includes("This bot isn’t in any of your workspaces"));
    expect(words()).toContain("It may have been deleted, or the link is from a workspace you’re not in.");
    await settle();
    await settle();
    expect(opened()).toEqual([]);
    expect(window.location.hash).toBe("#/project/laptop/invoices");
    act(() => [...dom.host.querySelectorAll("button")].find((b) => b.textContent === "Go to your bots")?.click());
    await until(() => opened().length > 0);
    expect(words()).not.toContain("This bot isn’t in any of your workspaces");
  });

  it("finds a bot of another workspace from a tab already on one", async () => {
    await newTab("#/project/devbox/storefront?at=hub");
    personalAnswers();
    acmeAnswers();
    await until(() => opened().length > 0);
    act(() => void (window.location.hash = "#/project/laptop/billing"));
    await until(() => opened().length > 1);
    expect(opened()).toEqual(["hub:storefront", "a1b2:billing"]);
    expect(window.location.hash).toBe("#/project/laptop/billing?at=a1b2");
  });

  it("changes nothing with one workspace", async () => {
    await newTab("#/project/laptop/billing/decisions", [ACME]);
    acmeAnswers();
    await until(() => opened().length > 0);
    expect(opened()).toEqual(["a1b2:billing"]);
    expect(window.location.hash).toBe("#/project/laptop/billing/decisions");
  });
});
