// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { Activity } from "../../../shared/contracts";
import { AT, card, event, lane, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { markShown, UiProvider } from "../../ui";
import { domRoot, fakeHub, settle, type Call } from "../dom.test-util";
import { PanelHandleProvider } from "../shell/panel";
import { listView, panelPresentation } from "../shell/routes";
import { usePrList } from "../prs/PrsPane";
import { ProjectPanel } from "./ProjectPanel";
import { SimplePanel } from "./SimplePanel";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
const dom = domRoot();

const REPORT = { name: "menu", newest: { version: 1, title: "Menu", format: "md", by: "Lead", at: AT, bytes: 10 } };
type More = { prs?: unknown[]; state?: object; orders?: unknown[]; waiting?: unknown[]; admin?: boolean; features?: string[]; calls?: Call[]; files?: boolean; reports?: unknown[]; /** The whole panel, reading its own files. */ whole?: boolean; pins?: unknown[]; screens?: unknown[]; /** A read that waits, and who gets its release. */ hold?: string; held?: (go: () => void) => void; panel?: { shown: boolean; toggle: () => void } };

/** The page `show` last drew on: another view on the same data, and the data itself. */
let again: (view: ReactNode) => Promise<void>;
let data: ReturnType<typeof createDataLayer>;
const show = async (items: unknown[], automations: unknown[], more: More = {}) => {
  const state = { projectRef: project, lastSeq: 0, needsYou: false, leadWorking: false, ...more.state };
  const answers = (): Record<string, unknown> => ({
    orders_board: { orders: more.orders ?? [] },
    chat_history: { messages: more.waiting ?? [], moreBefore: false, moreAfter: false, state },
    chat_message_pins: { pins: more.pins ?? [] },
    browser_sessions: { sessions: more.screens ?? [] },
    artifacts_list: { artifacts: more.reports ?? [REPORT], files: [] },
    pr_list: { prs: more.prs ?? [] },
    checklist_get: { projectRef: project, items, updatedAt: AT },
    automation_list: { automations },
    hub_info: { version: "0.9.0", protocol: 1, busy: [], admin: more.admin ?? false, people: 3, me: { personId: "p_me", name: "Sam", role: more.admin ? "owner" : "member", createdAt: AT } },
  });
  const { hub, push } = fakeHub(async (tool) => {
    if (tool === more.hold) await new Promise<void>((go) => more.held?.(go));
    const output = answers()[tool];
    return output !== undefined ? { ok: true as const, output } : { ok: false as const, error: { code: "not_found", message: tool } };
  }, more.calls);
  const layer = createDataLayer(hub);
  data = layer;
  again = async (view) => {
    await dom.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <PanelHandleProvider value={more.panel ?? null}>{view}</PanelHandleProvider>
        </DataProvider>
      </UiProvider>,
    );
    for (let i = 0; i < 6; i++) await settle();
  };
  await again(more.whole ? <ProjectPanel project={project} view={listView("agents")} onWide={() => undefined} /> : <SimplePanel project={project} files={more.files ?? false} />);
  act(() => {
    push(live(more.features));
    const frame = snapshot(1);
    push(frame.t === "snapshot" ? { ...frame, snapshot: { ...frame.snapshot, projects: frame.snapshot.projects.map((p) => ({ ...p, simpleMode: true })) } } : frame);
    layer.store.setState({ chatStates: { [projectKey(project)]: state } });
  });
  for (let i = 0; i < 6; i++) await settle();
  return push;
};

/** The groups on the page, in order. */
const groups = () => [...dom.host.querySelectorAll("h3")].map((x) => x.textContent);
const press = (name: string) => act(() => [...dom.host.querySelectorAll<HTMLElement>("button")].find((x) => (x.getAttribute("aria-label") ?? x.textContent) === name)?.click());

it("opens on the bot: its face and name, its settings and Close", async () => {
  const toggle = vi.fn();
  await show([], [], { panel: { shown: true, toggle } });
  expect(dom.host.querySelector("header h2")?.textContent).toBe("storefront");
  expect(dom.host.querySelector("header [data-avatar]")?.getAttribute("data-avatar")).toBe("bot");
  press("Bot settings");
  expect(window.location.hash).toContain("settings");
  expect(toggle).not.toHaveBeenCalled();
  press("Close");
  expect(toggle).toHaveBeenCalledTimes(1);
});

it("puts what waits on you first, then what it does, what is to do and what comes up, then its files and pins", async () => {
  const todo = (id: number, state: string, text: string) => ({ id, state, text, updatedAt: AT });
  const pin = { messageId: "M9", seq: 9, author: "lead", text: "The menu", createdAt: AT, pinnedAt: AT, pinnedBy: { personId: "p_me", name: "Sam" } };
  await show(
    [todo(1, "todo", "Book the hall"), todo(2, "doing", "Compare caterers")],
    [{ automationId: "a1", projectRef: project, name: "Check prices", prompt: "Check prices", createdBy: "human", paused: false, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() }],
    {
      files: true,
      pins: [pin],
      features: ["chat_find_pins"],
      state: { needsYou: true, lastSeq: 1, waitEndedNotice: { at: AT, label: "Stopped", tone: "danger", stop: { why: "credit", provider: "Claude", line: "Claude key is out of credit" } } },
      waiting: [{ messageId: "M1", projectRef: project, seq: 1, author: "lead", state: "final", text: "Which hall?", createdAt: AT }],
    },
  );
  act(markShown);
  for (let i = 0; i < 3; i++) await settle();
  expect(groups()).toEqual(["Stopped", "Needs you", "Paused", "To do", "Coming up"]);
  const rows = [...dom.host.querySelectorAll("section:last-of-type button")].map((x) => x.textContent);
  expect(rows).toEqual(["Files and reports", "Pinned messages"]);
  expect(dom.host.textContent).not.toContain("Nothing pending");
  press("Files and reports");
  expect(window.location.hash).toMatch(/\/artifacts$/);
  press("Pinned messages");
  expect(window.location.hash).toMatch(/\/pinned$/);
});

it("shows a live screen in progress to watch, and one that asks under what needs you, to take over", async () => {
  const screen = (sessionId: string, more: object) => ({ sessionId, projectRef: project, laneId: "lead:devbox/storefront", state: "live", purpose: "Compare venues", createdAt: AT, updatedAt: AT, ...more });
  await show([], [], { features: ["browser_sessions"], screens: [screen("B1", {}), screen("B2", { takeoverRequested: true, takeoverReason: "It wants a code" })] });
  expect(groups()).toEqual(["Needs you", "In progress"]);
  expect([...dom.host.querySelectorAll("section")].map((x) => x.textContent)).toEqual(["Needs youIt wants a codeTake over", "In progress"]);
  const links = [...dom.host.querySelectorAll<HTMLAnchorElement>("section a")];
  expect(links.map((x) => x.getAttribute("href"))).toEqual([expect.stringMatching(/\/sessions\/B1$/)]);
});

it("holds its groups until the page's first read is in, so they come together", async () => {
  let release = (): void => undefined;
  await show([{ id: 1, state: "todo", text: "Book the hall", updatedAt: AT }], [], { hold: "automation_list", held: (go) => (release = go) });
  expect(dom.host.querySelector("header h2")?.textContent).toBe("storefront");
  expect(groups()).toEqual([]);
  act(release);
  for (let i = 0; i < 6; i++) await settle();
  expect(groups()).toEqual(["To do"]);
});

it("doesn't say nothing is pending while a change that waits on you is still being read", async () => {
  let release = (): void => undefined;
  const pr = { repo: "acme/shop", number: 7, title: "Price update", state: "open", url: "https://github.com/acme/shop/pull/7", author: { name: "Fleetd" }, review: {}, createdAt: AT, updatedAt: AT, queue: { state: "ready", canMerge: true } };
  await show([], [], { state: { toMerge: 1 }, prs: [pr], hold: "pr_list", held: (go) => (release = go) });
  await act(() => new Promise((go) => setTimeout(go, 3_150)));
  expect(dom.host.querySelector("header")?.nextElementSibling).not.toBeNull();
  expect(dom.host.textContent).not.toContain("Nothing pending");
  act(release);
  for (let i = 0; i < 6; i++) await settle();
  expect(dom.host.querySelector("section")?.textContent).toBe("Needs youA change to mergePrice updateOpen change");
});

it("shows its ways to files and pins together, so neither moves as the files are read", async () => {
  let release = (): void => undefined;
  const pin = { messageId: "M9", seq: 9, author: "lead", text: "The menu", createdAt: AT, pinnedAt: AT, pinnedBy: { personId: "p_me", name: "Sam" } };
  act(markShown);
  await show([], [], { whole: true, pins: [pin], features: ["chat_find_pins", "artifacts"], hold: "artifacts_list", held: (go) => (release = go) });
  const ways = () => [...dom.host.querySelectorAll("section button")].map((x) => x.textContent);
  expect(dom.host.querySelector("header")?.nextElementSibling).not.toBeNull();
  expect(ways()).toEqual([]);
  act(release);
  for (let i = 0; i < 6; i++) await settle();
  expect(ways()).toEqual(["Files and reports", "Pinned messages"]);
});

it("keeps its ways to files and pins where they are while an empty page is read again", async () => {
  let release = (): void => undefined;
  const pin = { messageId: "M9", seq: 9, author: "lead", text: "The menu", createdAt: AT, pinnedAt: AT, pinnedBy: { personId: "p_me", name: "Sam" } };
  const more: More = { whole: true, pins: [pin], features: ["chat_find_pins", "artifacts"], held: (go) => (release = go) };
  act(markShown);
  const push = await show([], [], more);
  await again(null);
  more.hold = "automation_list";
  act(() => push(event(2, "memory.changed")));
  await vi.waitFor(() => expect(data.queryClient.getQueryCache().findAll({ queryKey: ["call", "automation_list"] })[0]?.state.isInvalidated).toBe(true));
  await again(<ProjectPanel project={project} view={listView("agents")} onWide={() => undefined} />);
  const parts = () => [...(dom.host.querySelector("header")?.nextElementSibling?.children ?? [])].map((x) => [x.tagName, x.textContent]);
  expect(parts()).toEqual([["P", "\u00a0"], ["SECTION", "Files and reportsPinned messages"]]);
  act(release);
  for (let i = 0; i < 6; i++) await settle();
  expect(parts()).toEqual([["P", "Nothing pending"], ["SECTION", "Files and reportsPinned messages"]]);
});

it("doesn't go by what it read before it was closed: a change now ready to merge, or a first report", async () => {
  let release = (): void => undefined;
  const pr = { repo: "acme/shop", number: 7, title: "Price update", state: "open", url: "https://github.com/acme/shop/pull/7", author: { name: "Fleetd" }, review: {}, createdAt: AT, updatedAt: AT, queue: { state: "waiting", canMerge: false } };
  const pin = { messageId: "M9", seq: 9, author: "lead", text: "The menu", createdAt: AT, pinnedAt: AT, pinnedBy: { personId: "p_me", name: "Sam" } };
  const more: More = { whole: true, prs: [pr], reports: [], pins: [pin], features: ["chat_find_pins", "artifacts"], held: (go) => (release = go) };
  const Prs = () => (usePrList(project, true), null);
  const page = <ProjectPanel project={project} view={listView("agents")} onWide={() => undefined} />;
  const foot = () => [...dom.host.querySelectorAll("section:last-of-type button")].map((x) => x.textContent);
  act(markShown);
  const push = await show([], [], more);
  expect(dom.host.textContent).toContain("Nothing pending");
  expect(foot()).toEqual(["Pinned messages"]);
  await again(<Prs />);

  // Its first report came while it was closed.
  more.reports = [REPORT];
  more.hold = "artifacts_list";
  act(() => push(event(2, "artifacts.changed")));
  await vi.waitFor(() => expect(data.queryClient.getQueryCache().findAll({ queryKey: ["call", "artifacts_list"] })[0]?.state.isInvalidated).toBe(true));
  await again(page);
  expect(dom.host.querySelector("[data-simple]")).not.toBeNull();
  expect(foot()).toEqual([]);
  act(release);
  for (let i = 0; i < 6; i++) await settle();
  expect(foot()).toEqual(["Files and reports", "Pinned messages"]);

  // And a change became this person's to merge.
  await again(null);
  more.prs = [{ ...pr, queue: { state: "ready", canMerge: true } }];
  more.hold = "pr_list";
  act(() => {
    push(event(3, "change.state", { changeId: "X9", state: "ready" }));
    data.store.setState((s) => ({ chatStates: { [projectKey(project)]: { ...s.chatStates[projectKey(project)], projectRef: project, lastSeq: 0, needsYou: false, leadWorking: false, toMerge: 1 } } }));
  });
  await vi.waitFor(() => expect(data.queryClient.getQueryCache().findAll({ queryKey: ["call", "pr_list"] })[0]?.state.isInvalidated).toBe(true));
  await again(page);
  await act(() => new Promise((go) => setTimeout(go, 3_150)));
  expect(foot()).toEqual(["Files and reports", "Pinned messages"]);
  expect(dom.host.textContent).not.toContain("Nothing pending");
  act(release);
  for (let i = 0; i < 6; i++) await settle();
  expect(dom.host.querySelector("section")?.textContent).toBe("Needs youA change to mergePrice updateOpen change");
});

it("shows what the bot promised: its open to-dos, and the daily check it makes", async () => {
  const todo = (id: number, state: string, text: string) => ({ id, state, text, updatedAt: AT });
  await show(
    [todo(1, "todo", "Book the hall"), todo(2, "doing", "Compare caterers"), todo(3, "done", "Pick a date")],
    [{ automationId: "a1", projectRef: project, name: "Check the ticket prices", prompt: "Look at the ticket prices", createdBy: "lead:devbox/storefront", paused: false, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), watch: { kind: "other", every: "day" } }],
  );
  expect([...dom.host.querySelectorAll("[data-work]")].map((x) => [x.getAttribute("data-work"), x.textContent])).toEqual([["working", "Compare caterers"], ["todo", "Book the hall"]]);
  expect(dom.host.textContent).not.toContain("Pick a date");
  expect(dom.host.textContent).toContain("Coming up");
  expect(dom.host.textContent).toContain("Check the ticket prices");
  expect(dom.host.textContent).not.toContain("Nothing pending");
});

it("says in two words that nothing is on, with no group and nothing to explain", async () => {
  await show([], []);
  expect(groups()).toEqual([]);
  expect(dom.host.querySelector("header")?.nextElementSibling?.textContent).toBe("Nothing pending");
});

it("says what an order's agent does from the moment it starts, with a usual time only once one was measured", async () => {
  const starting = { kind: "starting", text: "Starting its computer", startedAt: AT } as const;
  const order = card("W1", { title: "A page that turns CSV into a table", lanes: [lane("T1", "starting")] });
  vi.useFakeTimers({ now: Date.parse(AT), toFake: ["Date"] });
  try {
    const push = await show([], [], { orders: [order] });
    const line = () => [...dom.host.querySelectorAll("section small")].map((x) => x.textContent);
    const says = (activity: Activity) =>
      act(() => push({ t: "live", frame: { at: AT, full: true, lanes: [liveLane("T1", "working", { activity: { activity, since: AT } })] } }));
    says(starting);
    expect(dom.host.textContent).toContain("In progressA page that turns CSV into a table");
    expect(line()).toEqual(["Starting its computer"]);
    says({ ...starting, usualMs: 40_000 });
    expect(line()).toEqual(["Starting its computer, usually about 40 seconds"]);
    says({ kind: "edit", path: "index.html" });
    expect(line()).toEqual(["Editing code"]);
  } finally {
    vi.useRealTimers();
  }
});

it("shows the schedule's time zone beside the time only when it differs from this device's zone", async () => {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const other = local === "America/New_York" ? "Europe/Amsterdam" : "America/New_York";
  const next = new Date(Date.now() + 3_600_000).toISOString();
  await show([], [
    { automationId: "same", projectRef: project, name: "Local reminder", prompt: "Take a break", createdBy: "human", paused: false, nextRunAt: next, schedule: { cron: "0 9 * * *", tz: local } },
    { automationId: "diff", projectRef: project, name: "Remote reminder", prompt: "Take a break", createdBy: "human", paused: false, nextRunAt: next, schedule: { cron: "0 9 * * *", tz: other } },
  ]);
  const summaries = [...dom.host.querySelectorAll("summary")];
  const localSummary = summaries.find((el) => el.textContent.includes("Local reminder"));
  const remoteSummary = summaries.find((el) => el.textContent.includes("Remote reminder"));
  expect(localSummary?.textContent).not.toContain(local);
  expect(remoteSummary?.textContent).toContain(other);
});

it("keeps the bot's notes to itself out of a reminder it set, and shows what a person wrote", async () => {
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const reminder = (automationId: string, name: string, prompt: string, createdBy: string) => ({ automationId, projectRef: project, name, prompt, createdBy, paused: false, nextRunAt: at, schedule: { at, tz: "UTC" } });
  await show([], [
    reminder("a1", "Order the coffee beans", "Remind them to order beans. Start no agents; close the order once the reminder is sent.", "lead:devbox/storefront"),
    reminder("a2", "Weekly numbers", "Add up last week's sales", "human"),
  ]);
  expect(dom.host.textContent).toContain("Order the coffee beans");
  expect(dom.host.textContent).not.toContain("Start no agents");
  expect(dom.host.textContent).toContain("Add up last week's sales");
  expect(dom.host.querySelectorAll("details button").length).toBe(2);
});

it.each([["owner", true, ["Open AI & models"]], ["member", false, []]] as const)("says a stopped bot stopped, with one way out for who can end it, and calls none of its work in progress: %s", async (_who, admin, buttons) => {
  const stop = { why: "credit", provider: "Claude", line: "Claude key is out of credit" };
  // Everyone's, as a question is open beside it: that lets nobody else end the stop.
  const state = { needsYou: true, waitEndedNotice: { at: AT, label: `Stopped: ${stop.line}.`, tone: "danger", stop } };
  const orders = [{ workstreamId: "W1", projectRef: project, title: "Build the seating chart", state: "open", lanes: [], prs: [] }];
  await show([], [], { state, orders, admin });
  const [first] = dom.host.querySelectorAll("section");
  expect(first?.querySelector("h3")?.textContent).toBe("Stopped");
  expect(first?.textContent).toContain(stop.line);
  expect([...(first?.querySelectorAll("button") ?? [])].map((x) => x.textContent)).toEqual(buttons);
  expect(dom.host.textContent).not.toContain("In progress");
  expect(dom.host.querySelector("[data-work]")?.textContent).toBe("Build the seating chart");
});

it("repeats only the question of a long bubble", async () => {
  const text = "I can't look at it yet: the App has no access to `acme/shop`. Is that the exact name?";
  await show([], [], { state: { needsYou: true, lastSeq: 1 }, waiting: [{ messageId: "M1", projectRef: project, seq: 1, author: "lead", state: "final", text, createdAt: AT }] });
  expect(dom.host.querySelector("section")?.textContent).toBe("Needs youIs that the exact name?Reply in chat");
});

it("dismisses a question the bot asked in its own words, on a hub that can", async () => {
  const calls: Call[] = [];
  const asked = { state: { needsYou: true, lastSeq: 1 }, waiting: [{ messageId: "M1", projectRef: project, seq: 1, author: "lead", state: "final", text: "Which hall do you want?", createdAt: AT }] };
  const buttons = () => [...dom.host.querySelectorAll<HTMLElement>("section button")].map((b) => b.textContent.trim());
  await show([], [], asked);
  expect(buttons()).toEqual(["Reply in chat"]);
  await show([], [], { ...asked, features: ["questions_dismiss"], calls });
  expect(buttons()).toEqual(["Reply in chat", "Dismiss"]);
  act(() => [...dom.host.querySelectorAll<HTMLElement>("section button")].at(-1)?.click());
  await settle();
  expect(calls.filter((c) => c.tool === "chat_ask_dismiss").map((c) => c.input)).toEqual([{ projectRef: project, messageId: "M1", part: 0 }]);
});

it("lists a change only this person may merge under what needs them, with a way to open it and none to put it away", async () => {
  const calls: Call[] = [];
  const pr = (number: number, more: object) => ({ repo: "acme/shop", number, title: `Change ${String(number)}`, state: "open", url: `https://github.com/acme/shop/pull/${String(number)}`, author: { name: "Fleetd" }, review: {}, createdAt: AT, updatedAt: AT, ...more });
  await show([], [], { calls, features: ["questions_dismiss"], state: { toMerge: 1 }, prs: [pr(7, { queue: { state: "ready", canMerge: true } }), pr(8, { queue: { state: "waiting" } }), pr(6, { state: "merged", queue: { state: "ready", canMerge: true } })] });
  const [first] = dom.host.querySelectorAll("section");
  expect(first?.textContent).toBe("Needs youA change to mergeChange 7Open change");
  act(() => first?.querySelector("button")?.click());
  expect(window.location.hash).toContain("acme/shop");
  expect(window.location.hash).toContain("7");
  // It opens over the bot's one page, and its way back is to that page.
  const view = (pr: { repo: string; number: number } | null) => panelPresentation({ tab: "prs", pr }, true);
  expect([view({ repo: "acme/shop", number: 7 }), view(null)]).toEqual(["detail", "simple"]);
  // Nothing asked of GitHub while no change waits.
  calls.length = 0;
  await show([], [], { calls });
  expect(calls.some((c) => c.tool === "pr_list")).toBe(false);
  expect(dom.host.textContent).not.toContain("A change to merge");
});
