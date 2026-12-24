// @vitest-environment happy-dom
// The sidebar's line under a bot whose newest message is a proposed bot's card: it changes as the card does.
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import propose from "../../../../fixtures/inline/propose.json";
import type { ChatMessage } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { live, snapshot } from "../../src/data/fixtures.test-util";
import { createDataLayer, type DataLayer } from "../../src/data/queries";
import type { ProjectRow } from "../../src/data/selectors";
import { markShown } from "../../ui/lib/idle";
import { domRoot, fakeHub, settle } from "../dom.test-util";
import { latestOf, linesOf, readAll, useFollowLatest } from "./latest";
import { toSidebar } from "./model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

markShown();

const { render } = domRoot();
const KEY = "devbox/storefront";
const projectRef = { machineId: "devbox", projectId: "storefront" };
const text = (seq: number, author: ChatMessage["author"]): ChatMessage => ({ messageId: `m${String(seq)}`, projectRef, seq, author, state: "final", text: "Noted", createdAt: `2026-10-19T10:00:0${String(seq)}.000Z` });
const card = (state: string, by?: string): ChatMessage => ({ ...text(2, "lead"), text: "", item: { ...propose.items[0], state, by } as unknown as NonNullable<ChatMessage["item"]> });
/** The hub's event for `m`; without its body when it is too big for one. */
const event = (seq: number, m: ChatMessage, big = false): HubFrame => ({
  t: "event",
  event: { seq, at: m.createdAt, type: "chat.message", summary: "", data: { projectRef, messageId: m.messageId, seq: m.seq, author: m.author, state: m.state, ...(big ? {} : { message: m }) } },
});

function Follow({ layer, live: up = true }: { layer: DataLayer; live?: boolean }) {
  useFollowLatest(layer, up ? [] : undefined, up);
  return null;
}

let hubs = 0;
/** A chat of `messages`, its line read; `held`: it is open, so its messages are on this computer. */
const follow = async (messages: ChatMessage[], held = false) => {
  const now = { messages };
  const page = (): CallOutcome => ({ ok: true, output: { messages: now.messages, moreBefore: false, moreAfter: false, state: { projectRef, needsYou: false, leadWorking: false, lastSeq: now.messages.at(-1)?.seq ?? 0 } } });
  const slow: { hold: boolean; go: (() => void)[] } = { hold: false, go: [] };
  const fake = fakeHub((tool) => {
    if (tool !== "chat_history") return Promise.resolve({ ok: true, output: {} });
    const out = page();
    return slow.hold ? new Promise((resolve) => slow.go.push(() => resolve(out))) : Promise.resolve(out);
  });
  hubs += 1;
  const layer = createDataLayer(fake.hub, Date.now, `lines-${String(hubs)}`);
  layer.start();
  await render(<Follow layer={layer} />);
  const push = async (frame: HubFrame) => {
    await act(async () => {
      fake.push(frame);
      await Promise.resolve();
    });
    await settle();
  };
  await push(live());
  await push(snapshot(1));
  layer.store.setState({ chatStates: { [KEY]: { projectRef, needsYou: false, leadWorking: false, lastSeq: now.messages.at(-1)?.seq ?? 0 } } });
  if (held) {
    layer.chat.open(KEY);
    await settle();
  }
  await readAll(layer, [KEY]);
  /** The link drops, and comes back with nothing said of what happened meanwhile. */
  const away = async (meanwhile: () => void) => {
    await render(<Follow layer={layer} live={false} />);
    meanwhile();
    await render(<Follow layer={layer} />);
    await settle();
  };
  return { layer, now, push, slow, away, line: () => linesOf(layer.hub)[KEY]?.text };
};

describe("the sidebar's line for a proposed bot", () => {
  it("says what the card says, as it is answered", async () => {
    const { push, line } = await follow([text(1, "human"), card("open")]);
    expect(line()).toBe("Asks for your approval");
    await push(event(2, card("approved", "human:Ada")));
    expect(line()).toBe("Creating: Garden");
    await push(event(3, card("ran", "human:Ada")));
    expect(line()).toBe("Created: Garden");
  });

  it("says so too with a line of fleetd's own after the card, and leaves a newer message's line alone", async () => {
    const { push, line } = await follow([card("open"), text(3, "system")]);
    await push(event(2, card("denied", "human:Ada")));
    expect(line()).toBe("Declined: Garden");
    await push(event(3, text(4, "lead")));
    await push(event(4, card("failed", "human:Ada")));
    expect(line()).toBe("Noted");
  });

  it("reads a card's line again as the link comes back, as it may have been answered elsewhere", async () => {
    const { now, away, line } = await follow([card("open"), text(3, "system"), text(4, "system")]);
    expect(line()).toBe("Asks for your approval");
    await away(() => (now.messages = [{ ...card("ran", "human:Ada"), updatedAt: "2026-10-19T10:01:00.000Z" }, text(3, "system"), text(4, "system")]));
    expect(line()).toBe("Created: Garden");
  });

  const LATER = "2026-10-19T10:01:00.000Z";
  const command = (state: string): ChatMessage => ({ ...text(2, "lead"), text: "", item: { kind: "command_approval", requestId: "Q1", machineId: "devbox", state } as unknown as NonNullable<ChatMessage["item"]> });
  const secret = (state: string): ChatMessage => ({ ...text(2, "lead"), text: "", item: { kind: "secret_request", requestId: "Q2", name: "KEY", text: "", state } as unknown as NonNullable<ChatMessage["item"]> });

  it.each([
    ["Asks for your approval", false, command],
    ["Asks for your approval", true, command],
    ["Asks for a secret", false, secret],
  ] as const)("goes back to the message before once any other request is answered: %s (the chat open: %s)", async (words, held, ask) => {
    const { now, push, line } = await follow([text(1, "human"), ask("open")], held);
    expect(line()).toBe(words);
    // The hub leaves an answered request out of what it reads.
    now.messages = [text(1, "human")];
    await push(event(2, { ...ask("denied"), updatedAt: LATER }));
    await settle();
    expect(line()).toBe("Noted");
  });

  it("does so for one that stays in the chat with who answered it", async () => {
    const { now, push, line } = await follow([text(1, "human"), command("open")]);
    const said = command("approved");
    const answered = { ...said, item: { ...said.item, byPerson: { personId: "p_ada", name: "Ada" } } as unknown as NonNullable<ChatMessage["item"]>, updatedAt: LATER };
    now.messages = [text(1, "human"), answered];
    await push(event(2, answered));
    expect(line()).toBe("Noted");
  });

  it("says whom a request waits on to everyone else", () => {
    const max = { personId: "p_max", name: "Max" };
    const said = (me: string, state = "open") => {
      const latest = { [KEY]: latestOf([{ ...command(state), for: max }]) };
      const row = { key: KEY, project: { ...projectRef, title: "Storefront" }, needsYou: false, state: "idle", working: false, running: 0, leadWorking: false } as unknown as ProjectRow;
      return toSidebar([row], { me, latest })?.[0]?.line;
    };
    expect(said("p_ada")).toBe("Waiting on Max");
    expect(said("p_max")).toBe("Asks for your approval");
    expect(said("p_ada", "denied")).toBe("");
  });

  it.each([["a command", command], ["a secret", secret]] as const)("does so for %s answered while this computer was away, and reads it no more", async (_, ask) => {
    const { layer, now, away, line } = await follow([text(1, "human"), ask("open")]);
    await away(() => (now.messages = [text(1, "human")]));
    expect(line()).toBe("Noted");
    expect(linesOf(layer.hub)[KEY]?.pending).toBeUndefined();
  });

  it("keeps the line of a request that comes while an earlier read is out", async () => {
    const { layer, now, push, slow, line } = await follow([text(1, "human")]);
    slow.hold = true;
    const reading = readAll(layer, [KEY], true);
    now.messages = [text(1, "human"), command("open")];
    await push(event(2, command("open")));
    slow.hold = false;
    for (const go of slow.go) go();
    await act(async () => reading);
    expect(line()).toBe("Asks for your approval");
  });

  it.each(["Asks for your approval", "New bot: Garden"])("does so for a line kept by an earlier build: %s", async (words) => {
    window.localStorage.setItem("fleetd.sidebarLatest", JSON.stringify({ old: { [KEY]: { text: words, at: card("open").createdAt, seq: 2 } } }));
    vi.resetModules();
    const kept = await import("./latest");
    const fake = fakeHub((tool) => Promise.resolve({ ok: true, output: tool === "chat_history" ? { messages: [card("failed", "human:Ada")] } : {} }));
    const layer = createDataLayer(fake.hub, Date.now, "old");
    layer.store.setState({ chatStates: { [KEY]: { projectRef, needsYou: false, leadWorking: false, lastSeq: 2 } } });
    (await import("../../ui/lib/idle")).markShown();
    function Kept() {
      kept.useFollowLatest(layer, [], true);
      return null;
    }
    await render(<Kept />);
    await vi.waitFor(() => expect(kept.linesOf("old")[KEY]?.text).toBe("Not created: Garden"), { timeout: 4_000 });
  });

  it("never goes back to an older copy that a slow read brings after the news", async () => {
    const { layer, now, push, slow, line } = await follow([card("open")]);
    slow.hold = true;
    now.messages = [{ ...card("approved", "human:Ada"), updatedAt: "2026-10-19T10:01:00.000Z" }];
    const reading = readAll(layer, [KEY], true);
    await push(event(2, { ...card("ran", "human:Ada"), updatedAt: "2026-10-19T10:02:00.000Z" }));
    expect(line()).toBe("Created: Garden");
    slow.hold = false;
    for (const go of slow.go) go();
    await act(async () => reading);
    expect(line()).toBe("Created: Garden");
  });

  it.each([false, true])("reads a card too big for its event again (the chat open: %s)", async (held) => {
    const { now, push, slow, line } = await follow([text(1, "human"), card("open")], held);
    expect(line()).toBe("Asks for your approval");
    // Approved, then made while the first read is still out: the line ends as the card does.
    slow.hold = true;
    now.messages = [text(1, "human"), { ...card("approved", "human:Ada"), updatedAt: "2026-10-19T10:01:00.000Z" }];
    await push(event(2, card("approved", "human:Ada"), true));
    now.messages = [text(1, "human"), { ...card("ran", "human:Ada"), updatedAt: "2026-10-19T10:01:01.000Z" }];
    await push(event(3, card("ran", "human:Ada"), true));
    slow.hold = false;
    for (const go of slow.go) go();
    await settle();
    await settle();
    expect(line()).toBe("Created: Garden");
  });
});
