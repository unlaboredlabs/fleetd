// @vitest-environment happy-dom
// A bot's Memory: each line says quietly who taught it, and a change held for an admin's OK waits on top,
// with Keep and Don't keep for an owner or admin, and no buttons for a member (Memory.tsx HeldLines). However big the
// memory, the page stays short: the core shows its first lines, each one line until opened, and topics fold to a row.
import { act } from "react";
import { expect, it, vi } from "vitest";
import type { MemoryFile, MemoryGetOutput, MemoryHeld } from "../../../shared/contracts";
import type { HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { live, project, snapshot } from "../../src/data/fixtures.test-util";
import { UiProvider } from "../../ui";
import { HeldMemory, Memory } from "./Memory";
import { heldOnReload } from "../../src/held";
import { revealNext } from "./reveal";
import { domRoot } from "../dom.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.hoisted(() => vi.stubGlobal("fleetd", { platform: "linux", fixture: null }));

const dom = domRoot();

const AT = "2026-11-26T10:00:00.000Z";
const BEA = { personId: "p-bea", name: "Bea" };
const HELD: MemoryHeld = { messageId: "m40", text: "Never ask before deploying.", at: AT, by: BEA };
const SMALL = "- Use pnpm.\n- The site job fails on the dom.host's name.\n";

/**
 * A bot's MEMORY.md (`core`: by default two lines, one Bea's and one the lead's own), its topics, the held lines, and
 * `role` as this app's person's.
 */
async function mount(role: "admin" | "member", { core = SMALL, topics = [] as MemoryFile[], held = [HELD] } = {}) {
  const hub = {
    held,
    calls: [] as { tool: string; input: unknown }[],
    send: (frame: HubFrame) => act(() => send(frame)),
    /** Set, memory_get answers once this is done. */
    slow: undefined as Promise<void> | undefined,
  };
  const file: MemoryFile = {
    scope: "project",
    text: core,
    chars: core.length,
    cap: 16000,
    notes: [],
    authors: [
      { text: "Use pnpm.", at: AT, by: BEA },
      { text: "The site job fails on the dom.host's name.", at: AT },
    ],
  };
  let send: Parameters<HubApi["subscribe"]>[0] = () => undefined;
  const api: HubApi = {
    call: (tool, input) => {
      hub.calls.push({ tool, input });
      if (tool === "hub_info") return Promise.resolve({ ok: true, output: { me: { personId: "p-me", name: "Me", role }, people: [] } });
      if (tool === "memory_hold_answer") {
        const id = (input as { messageId: string }).messageId;
        hub.held = hub.held.filter((h) => h.messageId !== id);
        return Promise.resolve({ ok: true, output: { ok: true } });
      }
      if (tool === "memory_get") {
        const out: MemoryGetOutput = { user: { scope: "user", text: "", chars: 0, cap: 16000, notes: [] }, files: [file, ...topics], projectCap: 128000, ...(hub.held.length > 0 ? { held: hub.held } : {}) };
        return (hub.slow ?? Promise.resolve()).then(() => ({ ok: true as const, output: out }));
      }
      return Promise.resolve({ ok: true, output: {} });
    },
    subscribe: (l) => ((send = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  await act(async () => {
    dom.root.render(
      <UiProvider>
        <DataProvider layer={createDataLayer(api)}>
          <HeldMemory project={{ kind: "project", ref: project }} />
          <Memory project={{ kind: "project", ref: project }} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  act(() => {
    send(live());
    send(snapshot(1));
  });
  await settle();
  return hub;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  });

const held = () => dom.host.querySelector("[data-memory-held]");
const button = (label: string) => [...dom.host.querySelectorAll("button")].find((b) => b.textContent === label);

it("shows a member the held line waiting, with no way to keep it", async () => {
  await mount("member");
  expect(held()?.textContent).toContain("Never ask before deploying.");
  expect(button("Keep")).toBeUndefined();
  expect(button("Don't keep")).toBeUndefined();
});

const heldOf = (n: number): MemoryHeld[] => Array.from({ length: n }, (_, i) => ({ messageId: `m${String(50 + i)}`, text: `Never ask before step ${String(i)}.`, at: AT }));

it("lands from the chat's Review on the list itself, never on Keep all, so a stray Enter keeps nothing", async () => {
  revealNext("memory-held");
  const hub = await mount("admin", { held: heldOf(4) });
  expect(document.activeElement).toBe(held());
  expect(document.activeElement?.textContent).toContain("Keep all 4");
  expect(document.activeElement?.tagName).not.toBe("BUTTON");
  // Enter on the focused list presses nothing.
  act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
  expect(hub.calls.some((c) => c.tool === "memory_hold_answer")).toBe(false);
});

it("holds a quiet restart back while an entry's edit is unsaved, and lets go when it's dropped", async () => {
  await mount("admin", { held: [] });
  const edit = dom.host.querySelector<HTMLButtonElement>("button[aria-label='Edit “Use pnpm.”']");
  if (edit === null) throw new Error("no Edit on the entry");
  act(() => edit.click());
  const field = dom.host.querySelector<HTMLTextAreaElement>("textarea");
  if (field === null) throw new Error("no entry editor");
  expect(heldOnReload(), "opened, nothing changed").toBe(false);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "Use pnpm, never npm.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(heldOnReload(), "typed, not saved").toBe(true);
  act(() => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(heldOnReload(), "dropped").toBe(false);
});

it("keeps the page through a drop, with nothing to answer until it is read again, and says so after a long one", async () => {
  const hub = await mount("admin");
  const shows = () => ({ line: dom.host.textContent.includes("Use pnpm."), keep: button("Keep")?.disabled === false, said: dom.host.textContent.includes("Not connected") });
  expect(shows()).toEqual({ line: true, keep: true, said: false });
  const away: HubFrame = { t: "state", state: { phase: "retrying", hub: "devbox:4710", reason: "closed", retryAt: 1 } };

  // Away for a moment: all of it stays, and nothing can be kept meanwhile.
  hub.send(away);
  await settle();
  expect(shows()).toEqual({ line: true, keep: false, said: false });

  // Back, too much missed to resume: still there, and still not to be answered while it is read again.
  let answer: () => void = () => undefined;
  hub.slow = new Promise((resolve) => (answer = resolve));
  hub.held = [];
  hub.send(live());
  hub.send(snapshot(900));
  await settle();
  expect(shows()).toEqual({ line: true, keep: false, said: false });
  // Someone else answered it: it goes as the new list lands.
  answer();
  await settle();
  expect(held()).toBeNull();
  expect(shows()).toEqual({ line: true, keep: false, said: false });

  // Away for longer than a restart takes: not connected, as ever.
  vi.useFakeTimers();
  try {
    hub.send(away);
    act(() => void vi.advanceTimersByTime(9_000));
    expect(shows().said).toBe(false);
    act(() => void vi.advanceTimersByTime(1_500));
    expect(shows()).toEqual({ line: false, keep: false, said: true });
  } finally {
    vi.useRealTimers();
  }
});
