// @vitest-environment happy-dom
// Where a bot is in the sidebar's list: by when you or its lead last wrote there, and by nothing its work does.
import { act } from "react";
import { beforeEach, expect, it } from "vitest";
import type { ChatMessage, ProjectSummary } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { markShown } from "../../ui/lib/idle";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { useSidebarProjects } from "./data";
import { arranged } from "./pins";
import { shownRows, resetSidebarView } from "./sidebarLayout";

markShown();
const page = domRoot();
beforeEach(() => {
  window.localStorage.clear();
  resetSidebarView();
});

const at = (minute: number) => `2026-12-24T10:${String(minute).padStart(2, "0")}:00.000Z`;
const ref = (projectId: string) => ({ machineId: "devbox", projectId });
const said = (projectId: string, seq: number, minute: number, more: Partial<ChatMessage> = {}): ChatMessage => ({ messageId: `m${String(seq)}`, projectRef: ref(projectId), seq, author: "lead", state: "final", text: "Noted", createdAt: at(minute), ...more });
const approval = (state: string) => ({ text: "", item: { kind: "command_approval", requestId: "Q1", machineId: "devbox", state } as unknown as NonNullable<ChatMessage["item"]> });

/** Three bots, each with what it last said: Bookkeeping newest, then Garden, then Storefront; `quiet` has no messages. */
async function mount(chats: Record<string, ChatMessage[]>) {
  const state = (id: string) => {
    const last = chats[id]?.at(-1);
    return { projectRef: ref(id), needsYou: false, leadWorking: false, lastSeq: last?.seq ?? 0, ...(last === undefined ? {} : { lastMessageAt: last.createdAt }) };
  };
  const { hub, push } = fakeHub((tool, input) => {
    if (tool !== "chat_history") return Promise.resolve({ ok: true, output: {} });
    const id = (input as { projectRef: { projectId: string } }).projectRef.projectId;
    return Promise.resolve({ ok: true, output: { messages: chats[id] ?? [], moreBefore: false, moreAfter: false, state: state(id) } });
  });
  const layer = createDataLayer(hub, Date.now, `order-${String(Math.random())}`);
  layer.start();
  let order: readonly string[] = [];
  function List() {
    const rows = useSidebarProjects(null);
    order = shownRows((rows ?? []).map((r) => ({ ...r, hub: "h" })), { hub: "h", sort: "recent", compact: false }, "h").map((r) => r.project.title);
    return null;
  }
  await act(async () => {
    page.root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <List />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  const send = async (frame: HubFrame) => {
    act(() => push(frame));
    await settle();
    await act(() => new Promise((r) => setTimeout(r, 80)));
  };
  await send(live());
  await send(snapshot(1));
  const [any] = Object.values(layer.store.getState().projects);
  if (any === undefined) throw new Error("the snapshot has no project");
  const projects = Object.keys(chats).map((id): ProjectSummary => ({ ...any, ...ref(id), title: id, lastActivityAt: at(0) }));
  const set = async (more: Partial<ReturnType<typeof layer.store.getState>>) => {
    act(() => layer.store.setState(more));
    await settle();
    await act(() => new Promise((r) => setTimeout(r, 80)));
  };
  await set({ projects: Object.fromEntries(projects.map((p) => [`devbox/${p.projectId}`, p])), chatStates: Object.fromEntries(Object.keys(chats).map((id) => [`devbox/${id}`, state(id)])) });
  const row = (id: string) => {
    const { projects: now, chatStates } = layer.store.getState();
    const key = `devbox/${id}`;
    const project = now[key];
    const chat = chatStates[key];
    if (project === undefined || chat === undefined) throw new Error(`no bot ${id}`);
    return { now, chatStates, key, project, chat };
  };
  /** `id`'s agents or lead got to work at `minute`: the project moved, and nobody wrote. */
  const works = (id: string, minute: number) => {
    const { now, chatStates, key, project, chat } = row(id);
    return set({ projects: { ...now, [key]: { ...project, lastActivityAt: at(minute) } }, chatStates: { ...chatStates, [key]: { ...chat, leadWorking: true } } });
  };
  const waits = (id: string) => {
    const { chatStates, key, chat } = row(id);
    return set({ chatStates: { ...chatStates, [key]: { ...chat, needsYou: true } } });
  };
  let seq = 10;
  const message = (m: ChatMessage) => send({ t: "event", event: { seq: ++seq, at: m.createdAt, type: "chat.message", summary: "", data: { projectRef: m.projectRef, messageId: m.messageId, seq: m.seq, author: m.author, state: m.state, message: m } } });
  return { order: () => order, works, waits, message };
}

const CHATS = { Storefront: [said("Storefront", 1, 1)], Garden: [said("Garden", 1, 2)], Bookkeeping: [said("Bookkeeping", 1, 3)] };

it("moves a bot when somebody wrote there, not when it starts to work or to wait", async () => {
  const { order, works, waits, message } = await mount(CHATS);
  expect(order()).toEqual(["Bookkeeping", "Garden", "Storefront"]);
  await works("Storefront", 10);
  await waits("Garden");
  expect(order()).toEqual(["Bookkeeping", "Garden", "Storefront"]);
  await message(said("Storefront", 2, 11, { author: "human", text: "Ship it" }));
  expect(order()).toEqual(["Storefront", "Bookkeeping", "Garden"]);
});

it("keeps a bot's place once its request is answered, though its line goes back to an older message", async () => {
  const { order, message } = await mount(CHATS);
  await message(said("Storefront", 2, 11, approval("open")));
  expect(order()).toEqual(["Storefront", "Bookkeeping", "Garden"]);
  await message(said("Storefront", 2, 11, { ...approval("denied"), updatedAt: at(12) }));
  expect(order()).toEqual(["Storefront", "Bookkeeping", "Garden"]);
});

it("leaves a bot nobody has written to, or that only fleetd's own lines are left of, where it is while it works", async () => {
  const system = [1, 2, 3].map((n) => said("Garden", n, 4 + n, { author: "system" }));
  const { order, works } = await mount({ Storefront: [], Garden: system, Bookkeeping: [said("Bookkeeping", 1, 3)] });
  const before = order();
  expect(before).toEqual(["Garden", "Bookkeeping", "Storefront"]);
  await works("Storefront", 20);
  await works("Garden", 21);
  expect(order()).toEqual(before);
});

it("moves nothing while the pointer is over the list, and takes the new order once it leaves", () => {
  const row = (id: string, minute: number) => ({ key: id, at: at(minute), project: { title: id }, hub: "h", pinned: false });
  const held = ["Bookkeeping", "Garden", "Storefront"].map((key) => ({ key, section: undefined }));
  const now = [row("Storefront", 11), row("Bookkeeping", 3), row("Garden", 2)];
  const drawn = (rows: typeof now) => shownRows(rows, { hub: "h", sort: "recent", compact: false }, "h").map((r) => r.key);
  expect(drawn(arranged(now, undefined, held))).toEqual(["Bookkeeping", "Garden", "Storefront"]);
  expect(drawn(arranged(now, undefined))).toEqual(["Storefront", "Bookkeeping", "Garden"]);
});
