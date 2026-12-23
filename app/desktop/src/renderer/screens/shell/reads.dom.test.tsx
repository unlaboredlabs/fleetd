// @vitest-environment happy-dom
// What you have seen in each chat, shared with your other devices through the hub, and the number it makes on the
// app's icon (reads.ts). The hub here keeps the marks as the real one does: forward only.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatRead, ChatSection, HumanRequest, ProjectRef, ProjectSummary } from "../../../shared/contracts";
import { UNSEEN_CASES } from "../../../shared/chatUnseenCases";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type DataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import type { ProjectChatState } from "../../src/data/chat-contract";
import { resetSeen } from "../../src/data/seen";
import { hideWait } from "../chat/hiddenWait";
import { useSidebarProjects } from "./data";
import type { SidebarProject } from "./model";
import { useIconCount } from "./reads";
import type { ProjectKey } from "./routes";
import { HIDDEN_SECTION } from "./sidebarLayout";

vi.hoisted(() => {
  (window as unknown as { fleetd: object }).fleetd = { platform: "linux", fixture: null, updates: { subscribe: () => () => undefined, state: () => new Promise(() => undefined) } };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = "2026-10-26T09:00:00.000Z";
const ME = { personId: "p_ada", name: "Ada" };
const BO = { personId: "p_bo", name: "Bo" };
const ref = (projectId: string): ProjectRef => ({ machineId: "devbox", projectId });
const project = (id: string, archived = false): ProjectSummary => ({
  ...ref(id),
  title: id,
  workspaceRoot: `/srv/${id}`,
  lastActivityAt: AT,
  threads: { failed: 0, idle: 0, running: 0, waiting: 0 },
  ...(archived ? { archivedAt: AT } : {}),
});
const chat = (id: string, lastSeq: number, more: Partial<ProjectChatState> = {}): ProjectChatState => ({ projectRef: ref(id), lastSeq, needsYou: false, leadWorking: false, ...more });
/** One whose lead asked something the person never answered. */
const asked = (id: string, lastSeq: number) => chat(id, lastSeq, { needsYou: true });

let host: HTMLDivElement;
let root: Root;
let layer: DataLayer;
let api: HubApi;
let listener: (frame: HubFrame) => void;
/** What the hub keeps, by bot; undefined: a hub from before the marks. */
let kept: Map<string, number> | undefined;
/** Who the hub says this app acts as. */
let person: typeof ME;
let sent: ChatRead[][];
let sections: ChatSection[];
let requests: Partial<HumanRequest>[];
let seq: number;
let focused: { mockReturnValue(on: boolean): unknown };
let shown: { rows: readonly SidebarProject[] | undefined; count: number | undefined; counts: number[] };

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.localStorage.clear();
  resetSeen();
  focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  kept = new Map();
  person = ME;
  sent = [];
  sections = [];
  requests = [];
  seq = 1;
  shown = { rows: undefined, count: undefined, counts: [] };
  const hub: HubApi = {
    call: (tool, input) => {
      const ok = (output: unknown) => Promise.resolve({ ok: true as const, output });
      const reads = () => [...(kept ?? [])].map(([id, at]) => ({ projectRef: ref(id), seq: at }));
      if (tool.startsWith("chat_reads_") && kept === undefined) return Promise.resolve({ ok: false, error: { code: "not_found", message: `No tool ${tool}.` } });
      if (tool === "chat_reads_get") return ok({ reads: reads() });
      if (tool === "chat_reads_set") {
        const given = (input as { reads: ChatRead[] }).reads;
        sent.push(given);
        for (const r of given) kept?.set(r.projectRef.projectId, Math.max(kept.get(r.projectRef.projectId) ?? 0, r.seq));
        return ok({ reads: reads().filter((r) => given.some((g) => g.projectRef.projectId === r.projectRef.projectId)) });
      }
      if (tool === "chat_sections_get") return ok({ sections });
      if (tool === "requests_list") return ok({ requests });
      if (tool === "hub_info") return ok({ me: person });
      if (tool === "orders_board") return ok({ orders: [] });
      return Promise.resolve({ ok: false, error: { code: "not_found", message: `${tool} isn't faked` } });
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  api = hub;
  layer = createDataLayer(hub);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = async (ms = 200) => {
  for (let i = 0; i < 4; i++) await act(() => vi.advanceTimersByTimeAsync(ms / 4));
};
/** Past the wait before marks go up. */
const sendMarks = () => settle(1_600);

const show = (rows: (typeof shown)["rows"], count: number | undefined) => {
  shown = { rows, count, counts: count === undefined || count === shown.counts.at(-1) ? shown.counts : [...shown.counts, count] };
};

/** What the frame's watcher reads (Shell.tsx HubWatch), with `open` on screen. */
function Watch({ open }: { open: ProjectKey | null }) {
  const rows = useSidebarProjects(open);
  const count = useIconCount(open);
  useEffect(() => show(rows, count));
  return null;
}
const open = async (id: string | null) => {
  const key = id === null ? null : ref(id);
  act(() =>
    root.render(
      <DataProvider layer={layer}>
        <Watch open={key} />
      </DataProvider>,
    ),
  );
  await settle();
};
const start = async (projects: ProjectSummary[], chats: ProjectChatState[], on: string | null = null) => {
  await open(on);
  act(() => {
    listener({ t: "state", state: { phase: "live", hub: "devbox:4710", protocol: 1 } });
    listener({ t: "snapshot", snapshot: { cursor: 1, attention: [], machines: [], projects, chats } });
  });
  await settle();
};
const happens = async (type: string, id: string, data: unknown) => {
  act(() => listener({ t: "event", event: { seq: ++seq, at: AT, type, summary: type, ...ref(id), data: data } }));
  await settle();
};
const says = (id: string, at: number, author: "lead" | "human" = "lead", person?: typeof ME) =>
  happens("chat.message", id, {
    projectRef: ref(id),
    messageId: `m${String(at)}`,
    seq: at,
    author,
    state: "complete",
    message: { messageId: `m${String(at)}`, projectRef: ref(id), seq: at, author, text: "Done.", state: "complete", at: AT, ...(person === undefined ? {} : { person }) },
  });
const unread = () => shown.rows?.filter((r) => r.unread).map((r) => r.key.split("/")[1]);
const mine = (marks: Record<string, number>) =>
  window.localStorage.setItem("fleetd.seenChats", JSON.stringify(Object.fromEntries(Object.entries(marks).map(([id, at]) => [`devbox/${id}`, at]))));

it("shows no number once every chat is read, whatever old questions were never answered", async () => {
  kept = new Map([["shop", 3], ["site", 5], ["docs", 1]]);
  await start([project("shop"), project("site"), project("docs")], [asked("shop", 3), asked("site", 5), asked("docs", 1)]);
  expect(shown.count).toBe(0);
  // Not for a moment on the way there either.
  expect(shown.counts).toEqual([0]);
  // The list still says who waits for an answer.
  expect(shown.rows?.map((r) => r.want?.word)).toEqual(["reply", "reply", "reply"]);
});

it("counts each case as the phone and the hub do, on its own and all together", async () => {
  const projects: ProjectSummary[] = [];
  const chats: ProjectChatState[] = [];
  for (const [i, c] of UNSEEN_CASES.entries()) {
    const id = `bot-${String(i)}`;
    const last = c.messages + (c.card === undefined ? 0 : 1);
    if (c.seen !== "none known") kept?.set(id, c.seen === "all" ? last : last - 1);
    projects.push(project(id, c.archived));
    const open = c.card === undefined ? [] : [{ messageId: "card", kind: "command_approval" as const, for: c.card === "mine" ? ME.personId : "p_bo" }];
    chats.push(chat(id, last, { needsYou: c.question === true || open.length > 0, ...(open.length > 0 ? { openItems: open } : {}) }));
    if (c.hidden === true) sections = [{ id: HIDDEN_SECTION, name: "Hidden", chats: [...(sections[0]?.chats ?? []), ref(id)] }];
  }
  await start(projects, chats);
  expect(shown.count).toBe(UNSEEN_CASES.filter((c) => c.counts).length);
  const wrong: string[] = [];
  for (const [i, c] of UNSEEN_CASES.entries()) {
    act(() => {
      listener({ t: "snapshot", snapshot: { cursor: ++seq, attention: [], machines: [], projects: projects.slice(i, i + 1), chats: chats.slice(i, i + 1) } });
    });
    await settle();
    if (shown.count !== Number(c.counts)) wrong.push(`${c.name}: ${String(shown.count)}`);
  }
  expect(wrong).toEqual([]);
});

it("rises by one for a chat with new messages and a card, and falls as it is read here, telling the hub once", async () => {
  kept = new Map([["shop", 1], ["site", 1]]);
  await start([project("shop"), project("site")], [chat("shop", 1), chat("site", 1)], "site");
  await says("shop", 2);
  await says("shop", 3);
  expect(shown.count).toBe(1);
  expect(unread()).toEqual(["shop"]);
  await happens("chat.waiting", "shop", chat("shop", 4, { needsYou: true, openItems: [{ messageId: "m4", kind: "secret_request" }] }));
  expect(shown.count).toBe(1);
  await open("shop");
  // Read, but its card is still open.
  expect(unread()).toEqual([]);
  expect(shown.count).toBe(1);
  await happens("chat.waiting", "shop", chat("shop", 4));
  expect(shown.count).toBe(0);
  await sendMarks();
  expect(sent).toEqual([[{ projectRef: ref("shop"), seq: 4 }]]);
  // A chat streaming on screen is one call a moment, not one a message, and never counts.
  sent.length = 0;
  shown.counts = [];
  for (let at = 5; at < 25; at++) {
    act(() => listener({ t: "event", event: { seq: ++seq, at: AT, type: "chat.waiting", summary: "", ...ref("shop"), data: { ...chat("shop", at) } } }));
    await act(() => vi.advanceTimersByTimeAsync(20));
  }
  await sendMarks();
  expect(sent.length).toBeLessThanOrEqual(2);
  expect(sent.at(-1)).toEqual([{ projectRef: ref("shop"), seq: 24 }]);
  expect(shown.counts.filter((n) => n > 0)).toEqual([]);
});

it("follows a chat read on another device, and what you wrote there, and never goes back", async () => {
  kept = new Map([["shop", 1], ["site", 1]]);
  await start([project("shop"), project("site")], [chat("shop", 1), chat("site", 1)]);
  await says("shop", 2);
  await says("site", 2);
  expect(shown.count).toBe(2);
  kept.set("shop", 2);
  await happens("chat.reads", "shop", { personId: ME.personId });
  expect(unread()).toEqual(["site"]);
  expect(shown.count).toBe(1);
  // Yours from the phone reads the chat up to it; a teammate's is new to you.
  await says("site", 3, "human", ME);
  expect(shown.count).toBe(0);
  await says("site", 4, "human", { personId: "p_bo", name: "Bo" });
  expect(shown.count).toBe(1);
  // An older mark from the hub changes nothing.
  kept.set("shop", 1);
  await happens("chat.reads", "shop", { personId: ME.personId });
  expect(unread()).toEqual(["site"]);
});

it("keeps old chats read after the update: this computer's own marks go up, and one no device has a mark for starts read", async () => {
  mine({ shop: 3, site: 4 });
  resetSeen();
  kept = new Map([["docs", 7]]);
  await start([project("shop"), project("site"), project("docs"), project("old")], [asked("shop", 3), chat("site", 6), chat("docs", 9), asked("old", 50)]);
  // Site has two messages newer than this computer's mark, docs two newer than the phone's.
  expect(unread()).toEqual(["docs", "site"]);
  expect(shown.count).toBe(2);
  await sendMarks();
  expect(kept).toEqual(new Map([["docs", 7], ["shop", 3], ["site", 4], ["old", 50]]));
});

it("on a workspace from before the marks, counts the bots that wait on you, as before", async () => {
  kept = undefined;
  mine({ shop: 3, site: 1 });
  resetSeen();
  await start([project("shop"), project("site"), project("new")], [asked("shop", 3), chat("site", 6), chat("new", 9)]);
  expect(shown.count).toBe(1);
  expect(unread()).toEqual(["site"]);
  await open("site");
  await sendMarks();
  expect(unread()).toEqual([]);
  expect(sent).toEqual([]);
});

it("counts a message that comes into the open chat while you are in another app, until you are back", async () => {
  kept = new Map([["shop", 1]]);
  await start([project("shop")], [chat("shop", 1)], "shop");
  focused.mockReturnValue(false);
  act(() => void window.dispatchEvent(new Event("blur")));
  await settle();
  await says("shop", 2);
  await sendMarks();
  expect(shown.count).toBe(1);
  expect(sent).toEqual([]);
  focused.mockReturnValue(true);
  act(() => void window.dispatchEvent(new Event("focus")));
  await sendMarks();
  expect(shown.count).toBe(0);
  expect(kept.get("shop")).toBe(2);
});

it("lowers the number when a new question is hidden with the ×", async () => {
  kept = new Map([["shop", 1]]);
  await start([project("shop")], [chat("shop", 1)]);
  await happens("chat.waiting", "shop", asked("shop", 2));
  expect(shown.count).toBe(1);
  // The × is in the chat's own top bar: it is open as it is pressed.
  await open("shop");
  act(() => hideWait("devbox/shop", "m2", 2));
  await open(null);
  expect(shown.count).toBe(0);
});

it("lists an archived bot while a card in it waits on you, with its mark, as the number counts it", async () => {
  kept = new Map([["old", 2], ["quiet", 1]]);
  requests = [{ requestId: "R1", projectRef: ref("old"), kind: "approval", state: "open", text: "Deploy it?" }];
  const card = { messageId: "m2", kind: "command_approval" as const };
  await start([project("old", true), project("quiet", true)], [chat("old", 2, { needsYou: true, openItems: [card] }), chat("quiet", 5)]);
  expect(shown.rows?.map((r) => [r.key, r.want?.word])).toEqual([["devbox/old", "approve"]]);
  expect(shown.count).toBe(1);
  requests = [];
  await happens("chat.waiting", "old", chat("old", 2));
  expect(shown.rows).toEqual([]);
  expect(shown.count).toBe(0);
});

it("sends a chat read here at once, and what waits as the page goes", async () => {
  kept = new Map([["shop", 1], ["site", 1]]);
  await start([project("shop"), project("site")], [chat("shop", 2), chat("site", 2)]);
  await open("shop");
  // No second to close the tab in.
  expect(sent).toEqual([[{ projectRef: ref("shop"), seq: 2 }]]);
  await open("site");
  expect(sent.length).toBe(1);
  act(() => void window.dispatchEvent(new Event("pagehide")));
  expect(sent[1]).toEqual([{ projectRef: ref("site"), seq: 2 }]);
  await sendMarks();
  expect(sent.length).toBe(2);
});

it("keeps each person's marks apart in one browser: none of the last one's are the next one's, and theirs are there again", async () => {
  mine({ shop: 1 });
  resetSeen();
  await start([project("shop"), project("site")], [chat("shop", 1), chat("site", 3)], "shop");
  await says("shop", 2);
  await sendMarks();
  expect(kept).toEqual(new Map([["shop", 2], ["site", 3]]));

  // Bo signs in on the same browser, who had read less of the shop elsewhere and never opened the site.
  const signIn = async (who: typeof ME, marks: Map<string, number>, more: number) => {
    act(() => root.unmount());
    root = createRoot(host);
    resetSeen();
    person = who;
    kept = marks;
    sent = [];
    layer = createDataLayer(api);
    await start([project("shop"), project("site")], [chat("shop", more), chat("site", 3)]);
    await sendMarks();
  };
  await signIn(BO, new Map([["shop", 1]]), 2);
  expect(kept).toEqual(new Map([["shop", 1], ["site", 3]]));
  expect(unread()).toEqual(["shop"]);
  expect(shown.count).toBe(1);

  // Ada again, on a hub that lost her marks: this browser still has them.
  await signIn(ME, new Map(), 4);
  expect(kept).toEqual(new Map([["shop", 2], ["site", 3]]));
  expect(shown.count).toBe(1);
});
