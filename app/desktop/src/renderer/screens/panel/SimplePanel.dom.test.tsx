// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { Activity } from "../../../shared/contracts";
import { AT, card, lane, live, liveLane, project, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { projectKey } from "../../src/data/store";
import { UiProvider } from "../../ui";
import { domRoot, fakeHub, settle, type Call } from "../dom.test-util";
import { panelPresentation } from "../shell/routes";
import { SimplePanel } from "./SimplePanel";

vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));
const dom = domRoot();

const show = async (items: unknown[], automations: unknown[], more: { prs?: unknown[]; state?: object; orders?: unknown[]; waiting?: unknown[]; admin?: boolean; features?: string[]; calls?: Call[] } = {}) => {
  const state = { projectRef: project, lastSeq: 0, needsYou: false, leadWorking: false, ...more.state };
  const answers: Record<string, unknown> = {
    orders_board: { orders: more.orders ?? [] },
    chat_history: { messages: more.waiting ?? [], moreBefore: false, moreAfter: false, state },
    pr_list: { prs: more.prs ?? [] },
    checklist_get: { projectRef: project, items, updatedAt: AT },
    automation_list: { automations },
    hub_info: { version: "0.9.0", protocol: 1, busy: [], admin: more.admin ?? false, people: 3, me: { personId: "p_me", name: "Sam", role: more.admin ? "owner" : "member", createdAt: AT } },
  };
  const { hub, push } = fakeHub((tool) => Promise.resolve(tool in answers ? { ok: true as const, output: answers[tool] } : { ok: false as const, error: { code: "not_found", message: tool } }), more.calls);
  const layer = createDataLayer(hub);
  await dom.render(
    <UiProvider>
      <DataProvider layer={layer}>
        <SimplePanel project={project} files={false} />
      </DataProvider>
    </UiProvider>,
  );
  act(() => {
    push(live(more.features));
    push(snapshot(1));
    layer.store.setState({ chatStates: { [projectKey(project)]: state } });
  });
  for (let i = 0; i < 6; i++) await settle();
  return push;
};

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

it("says of an empty page what a new bot can do, with or without a repo", async () => {
  await show([], []);
  expect(dom.host.textContent).toContain("Nothing pending");
  expect(dom.host.textContent).toContain("to build a small tool, research something, or check a page every morning. You’ll see it here.");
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
    expect(line()).toEqual(["Starting its computer · usually about 40 seconds"]);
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
  expect(first?.querySelector("h2")?.textContent).toBe("Stopped");
  expect(first?.textContent).toContain(stop.line);
  expect([...(first?.querySelectorAll("button") ?? [])].map((x) => x.textContent)).toEqual(buttons);
  expect(dom.host.textContent).not.toContain("In progress");
  expect(dom.host.querySelector("[data-work]")?.textContent).toBe("Build the seating chart");
});

it("repeats only the question of a long bubble", async () => {
  const text = "I can't look at it yet: the App has no access to `acme/shop`. Is that the exact name?";
  await show([], [], { state: { needsYou: true, lastSeq: 1 }, waiting: [{ messageId: "M1", projectRef: project, seq: 1, author: "lead", state: "final", text, createdAt: AT }] });
  expect(dom.host.querySelector("section")?.textContent).toBe("Needs youIs that the exact name?Reply in chat ");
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
  expect(first?.textContent).toBe("Needs youA change to mergeChange 7Open change ");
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
