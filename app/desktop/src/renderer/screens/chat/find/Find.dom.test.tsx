// @vitest-environment happy-dom
// Find in a chat: asked on each key, with what the messages already here have shown before the hub answers; a search
// that failed, or that doesn't cover the whole chat yet, says so rather than "No results".
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatFindInput, ChatMessage } from "../../../../shared/contracts";
import type { HubApi } from "../../../src/data/queries";
import { createDataLayer } from "../../../src/data/queries";
import { emptyChat } from "../../../src/data/chat";
import { AT, live, project, snapshot } from "../../../src/data/fixtures.test-util";
import { DataProvider } from "../../../src/data/react";
import { projectKey } from "../../../src/data/store";
import { UiProvider } from "../../../ui";
import { useShown, type ShownMark } from "../shown";
import { runCommand } from "../../palette";
import { Find } from "./Find";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const msg = (seq: number, text: string): ChatMessage => ({ messageId: `m${String(seq)}`, projectRef: project, seq, author: "lead", text, attachments: [], createdAt: AT, state: "final" });
const hit = (seq: number, text: string) => ({ messageId: `m${String(seq)}`, seq, author: "lead", createdAt: AT, text, marks: [] });
const FAILED = { ok: false, error: { code: "offline", message: "Not connected." } };

/** Each chat_find asked, and how to answer it. */
let asked: { readonly input: ChatFindInput; readonly answer: (outcome: unknown) => Promise<void> }[] = [];
let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
let host: HTMLDivElement;
let root: Root;
const jumps: string[] = [];
const WHO = { me: "p_1", people: [] };
const hub: HubApi = {
  call: (tool, input) =>
    tool !== "chat_find"
      ? Promise.resolve({ ok: true, output: {} } as never)
      : new Promise((done) => {
          asked.push({ input: input as ChatFindInput, answer: (outcome) => act(async () => (done(outcome as never), await Promise.resolve())) });
        }),
  subscribe: (l) => ((send = l), () => undefined),
  resync: () => Promise.resolve(),
  focus: () => Promise.resolve(),
  chat: () => Promise.resolve(),
};

beforeEach(() => {
  asked = [];
  jumps.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const open = (messages: readonly ChatMessage[] = []) => {
  const layer = createDataLayer(hub);
  act(() => {
    send(live());
    send(snapshot(1));
    layer.store.setState({ chats: { [projectKey(project)]: { ...emptyChat, messages: [...messages] } } });
  });
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={layer}>
          <Find project={project} bot="storefront" who={WHO} names={new Map()} focus={0} onJump={(id) => jumps.push(id)} onClose={() => undefined} />
        </DataProvider>
      </UiProvider>,
    ),
  );
};
const field = () => host.querySelector("input") as HTMLInputElement;
const type = (text: string) =>
  act(() => {
    // React listens to the element's own setter.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (key: string) => act(async () => (field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })), await Promise.resolve()));
const rows = () => [...host.querySelectorAll("[role=option]")].map((r) => r.textContent);
const words = () => asked.map((a) => a.input.words);

it("asks on the key itself, one search at a time and then only the newest", async () => {
  open();
  type("sh");
  expect(words()).toEqual(["sh"]);
  type("shi");
  type("ship");
  expect(words()).toEqual(["sh"]);
  await asked[0]?.answer({ ok: true, output: { hits: [hit(1, "an old answer")], more: false } });
  expect(words()).toEqual(["sh", "ship"]);
  // The answer to what is no longer typed is never shown.
  expect(rows()).toEqual([]);
  await asked[1]?.answer({ ok: true, output: { hits: [hit(2, "the ship")], more: false, count: 1 } });
  expect(rows()).toEqual([expect.stringContaining("the ship")]);
});

it("shows what the messages here have at once, then the hub's answer", async () => {
  open([msg(8, "Shipping is late"), msg(9, "Nothing here")]);
  type("shipping");
  expect(rows()).toEqual([expect.stringContaining("Shipping is late")]);
  expect(host.querySelector("mark")?.textContent).toBe("Shipping");
  await asked[0]?.answer({ ok: true, output: { hits: [hit(8, "Shipping is late"), hit(2, "shipping, long ago")], more: false, count: 2 } });
  expect(rows()).toHaveLength(2);
  expect(host.textContent).toMatch(/^2/u);
});

it("says a search failed, not that there are no results, and tries again", async () => {
  open();
  type("landlord");
  await asked[0]?.answer(FAILED);
  expect(host.textContent).toContain("Couldn’t search the whole chat.");
  expect(host.textContent).not.toContain("No results");
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")?.click());
  expect(words()).toEqual(["landlord", "landlord"]);
  await asked[1]?.answer({ ok: true, output: { hits: [], more: false, count: 0 } });
  expect(host.textContent).not.toContain("Couldn’t search");
  expect(host.textContent).toContain("No results");
});

it("keeps what the messages here have when the search failed, and asks again once the link is back", async () => {
  open([msg(8, "the landlord wrote")]);
  type("landlord");
  await asked[0]?.answer(FAILED);
  expect(rows()).toHaveLength(1);
  expect(host.textContent).toContain("Couldn’t search the whole chat.");
  act(() => send({ t: "state", state: { phase: "connecting", hub: "devbox:4710" } } as never));
  expect(asked).toHaveLength(1);
  act(() => {
    send(live());
    send(snapshot(2));
  });
  expect(words()).toEqual(["landlord", "landlord"]);
});

it("says while the chat's older messages can't all be found yet", async () => {
  open();
  type("landlord");
  await asked[0]?.answer({ ok: true, output: { hits: [], more: false, count: 0, indexing: true } });
  expect(host.textContent).toContain("Older messages are still being made searchable.");
  expect(host.textContent).not.toContain("No results");
});

it("says so when the next page can't be read, and reads it on Try again", async () => {
  open();
  type("ship");
  await asked[0]?.answer({ ok: true, output: { hits: [hit(9, "ship nine"), hit(8, "ship eight")], more: true, count: 3 } });
  await press("Enter");
  expect(jumps).toEqual(["m9"]);
  expect(asked[1]?.input.before).toBe("m8");
  await asked[1]?.answer(FAILED);
  await press("Enter");
  await asked[2]?.answer(FAILED);
  expect(jumps).toEqual(["m9", "m8"]);
  // On the last one read: the next asks for the page once more, and the list says why it stays there.
  await press("Enter");
  expect(asked[3]?.input.before).toBe("m8");
  await asked[3]?.answer(FAILED);
  expect(host.textContent).toContain("Couldn’t search the whole chat.");
  expect(jumps).toEqual(["m9", "m8"]);
  // The list's end, whose sight reads the next page, is out of view (nothing is laid out here): the button asks itself.
  act(() => [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")?.click());
  expect(asked).toHaveLength(5);
  expect(asked[4]?.input.before).toBe("m8");
  await asked[4]?.answer({ ok: true, output: { hits: [hit(1, "ship one")], more: false } });
  expect(rows()).toHaveLength(3);
  expect(host.textContent).not.toContain("Couldn’t search");
});

it("asks for the next page again once the link is back, with the list closed", async () => {
  open();
  type("ship");
  await asked[0]?.answer({ ok: true, output: { hits: [hit(9, "ship nine")], more: true, count: 2 } });
  await press("Enter");
  await asked[1]?.answer(FAILED);
  expect(rows()).toEqual([]);
  act(() => send({ t: "state", state: { phase: "connecting", hub: "devbox:4710" } } as never));
  act(() => {
    send(live());
    send(snapshot(2));
  });
  expect(asked).toHaveLength(3);
  expect(asked[2]?.input.before).toBe("m9");
});

/** The search over a chat whose shown message takes its mark, and with it the focus, as ChatScreen's list does. */
function FindInChat({ onClose }: { onClose: () => void }) {
  const [mark, setMark] = useState<ShownMark>();
  const row = useRef<HTMLDivElement>(null);
  const shown = useShown(row, mark);
  return (
    <>
      <div ref={row} data-row="" tabIndex={shown ? -1 : undefined} />
      <Find
        project={project}
        bot="storefront"
        who={WHO}
        names={new Map()}
        focus={0}
        onJump={(id) => (jumps.push(id), setMark((m) => ({ id, n: (m?.n ?? 0) + 1, at: Date.now() })))}
        onClose={onClose}
      />
    </>
  );
}

it("keeps the keys after the first Enter: Enter and ⌘G to the next hit, with Shift back, Escape closes", async () => {
  let closed = 0;
  act(() =>
    root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(hub)}>
          <FindInChat onClose={() => closed++} />
        </DataProvider>
      </UiProvider>,
    ),
  );
  type("ship");
  await asked[0]?.answer({ ok: true, output: { hits: [hit(9, "ship nine"), hit(8, "ship eight"), hit(7, "ship seven")], more: false, count: 3 } });
  // As the keyboard does it: a key goes to whatever has the focus.
  const key = (k: string, shiftKey = false) =>
    act(async () => (document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true })), await Promise.resolve()));
  await key("Enter");
  await key("Enter");
  await key("Enter");
  await key("Enter", true);
  expect(jumps).toEqual(["m9", "m8", "m7", "m8"]);
  // From anywhere, the message among them.
  (host.querySelector("[data-row]") as HTMLElement).focus();
  act(() => void runCommand("chat.findNext"));
  act(() => void runCommand("chat.findPrevious"));
  expect(jumps.slice(4)).toEqual(["m7", "m8"]);
  act(() => field().focus());
  await key("Escape");
  expect(closed).toBe(1);
});
