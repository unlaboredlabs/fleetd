// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import data from "../../../../fixtures/inline/items.json";
import hidden from "../../../../fixtures/inline/hidden.json";
import integrations from "../../../../fixtures/inline/integrations.json";
import propose from "../../../../fixtures/inline/propose.json";
import signIns from "../../../../fixtures/inline/sign-in.json";
import type { ChatItem } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { InlineChatItem } from "./InlineChatItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The sign-in forms' ids, Q41 to Q43, are other fixtures' too: here they are Q941 to Q943.
const forms = signIns.items.map((x) => ({ ...x, requestId: x.requestId.replace(/^Q/, "Q9") }));
const linked = {
  requestId: "Q801", kind: "command_approval", machineId: "home", state: "open",
  gated: {
    argv: ["echo", "example"], class: "credential", cwd: "/work/agent", reason: "Check the example", timeoutSec: 60,
    target: { machineId: "devbox", machineName: "Build computer", taskId: "T4", confirmationId: "this-card" },
  },
};
const items = [linked, ...data.items, ...integrations.items, ...hidden.items, ...propose.items, ...forms] as unknown as ChatItem[];
const item = (id: string): ChatItem => {
  const it = items.find((x) => x.requestId === id);
  if (it === undefined) throw new Error(`no item ${id}`);
  return it;
};

const KEY = "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=";
const snapshot: HubFrame = {
  t: "snapshot",
  snapshot: {
    cursor: 1,
    attention: [],
    machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: "2026-10-19T10:00:00.000Z", tags: [], boxPubKey: KEY }],
    projects: [],
  },
};

/** A hub whose approval_answer and sign_in_dismiss do what `answer` says; requests_list answers `requests`, every other read empty. */
const mount = (answer: (input: unknown) => Promise<CallOutcome>) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const answers: unknown[] = [];
  const requests: { current: Record<string, unknown>[] } = { current: [] };
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool !== "approval_answer" && tool !== "sign_in_dismiss") return Promise.resolve({ ok: true, output: tool === "requests_list" ? { requests: requests.current } : {} });
      answers.push(input);
      return answer(input);
    },
    subscribe: (l) => ((listener = l), () => undefined),
    resync: () => Promise.resolve(),
    focus: () => Promise.resolve(),
    chat: () => Promise.resolve(),
  };
  const layer = createDataLayer(hub);
  return { layer, answers, requests, send: (f: HubFrame) => listener(f) };
};

let hubs = 0;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = async (id: string, answer: (input: unknown) => Promise<CallOutcome> = () => Promise.resolve({ ok: true, output: {} })) => {
  const hub = mount(answer);
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={hub.layer}>
          <InlineChatItem item={item(id)} />
        </DataProvider>
      </UiProvider>,
    );
    await Promise.resolve();
  });
  // A hub of its own per test: what the person did is kept per hub and request.
  hubs += 1;
  await act(async () => {
    hub.send({ t: "state", state: { phase: "live", hub: `devbox-${String(hubs)}:4710`, protocol: 1 } });
    hub.send(snapshot);
    await Promise.resolve();
  });
  const show = async (shown: string | null) => {
    await act(async () => {
      root.render(
        <UiProvider>
          <DataProvider layer={hub.layer}>{shown === null ? null : <InlineChatItem item={item(shown)} />}</DataProvider>
        </UiProvider>,
      );
      await Promise.resolve();
    });
  };
  return { ...hub, show };
};

const button = (name: string): HTMLButtonElement => {
  const b = [...host.querySelectorAll("button")].find((x) => x.textContent.trim() === name);
  if (b === undefined) throw new Error(`no button ${name} in: ${host.textContent}`);
  return b;
};
const one = (selector: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(selector);
  if (el === null) throw new Error(`no ${selector} in: ${host.textContent}`);
  return el;
};
const has = (name: string) => [...host.querySelectorAll("button")].some((x) => x.textContent.trim() === name);
const press = async (target: Element, key: string, repeat = false) => {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
};
const click = async (b: HTMLButtonElement) => {
  await act(async () => {
    b.click();
    await Promise.resolve();
  });
};
const settle = () => act(async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
});

describe("a linked command", () => {
  it("shows the bound computer, folder and whole command before asking for confirmation", async () => {
    const hub = await render("Q801");
    expect(host.textContent).toContain("Build computer (devbox)");
    expect(host.textContent).toContain("/work/agent");
    expect(host.textContent).toContain("echo example");
    expect(has("Show command")).toBe(false);
    await click(button("Approve"));
    expect(hub.answers).toEqual([]);
    expect(one("[role=group]").textContent).toContain("Run this command on Build computer (devbox)?");
    await click(button("Yes, run it"));
    expect(hub.answers).toEqual([{ requestId: "Q801", decision: "approve", confirmationId: "this-card" }]);
  });

  it("can deny without confirming execution", async () => {
    const hub = await render("Q801");
    await click(button("Deny"));
    expect(hub.answers).toEqual([{ requestId: "Q801", decision: "deny" }]);
    expect(has("Approve")).toBe(false);
  });
});

describe("a command that can't be undone", () => {
  it("asks once more in the card; Esc backs out, a held Enter never runs it, a second Enter does", async () => {
    const hub = await render("Q4");
    await click(button("Approve"));
    expect(hub.answers).toEqual([]);
    expect(host.textContent).toContain("Run this on devbox? It can't be undone.");
    const question = one("[role=group]");
    expect(document.activeElement).toBe(question);

    await press(question, "Escape");
    expect(has("Yes, run it")).toBe(false);
    expect(document.activeElement).toBe(button("Approve"));
    expect(hub.answers).toEqual([]);

    await click(button("Approve"));
    await press(one("[role=group]"), "Enter", true);
    expect(hub.answers).toEqual([]);
    await press(one("[role=group]"), "Enter");
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q4", decision: "approve" }]);
    // Answered: one line, and focus stays on it.
    expect(host.textContent).toContain("Approved, running…");
    expect(document.activeElement?.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("a request the hub reopens", () => {
  // As requests_list holds it: the item's state, and its evidence (why it is open again) as the note.
  const request = (requestId: string, state: string, evidence?: string, answeredAt?: string) => ({
    requestId,
    kind: "approval",
    state,
    ...(evidence === undefined ? {} : { evidence }),
    ...(answeredAt === undefined ? {} : { answeredAt }),
  });
  let seq = 1;
  const updated = (requestId: string, state: string): HubFrame => {
    seq += 1;
    return { t: "event", event: { seq, at: "2026-10-19T10:31:00.000Z", type: "request.updated", summary: "", data: { requestId, kind: "approval", state } } };
  };
  // What a request.* event sets off: the batched refetch of requests_list, and its answer.
  const refetched = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

  it("still asks before a command that can't be undone runs, after the hub's events start again from 1", async () => {
    vi.useFakeTimers();
    const hub = await render("Q4");
    hub.requests.current = [request("Q4", "open")];
    // Events from before the hub was reset, with numbers far above its new ones.
    seq = 899;
    act(() => {
      hub.send(updated("Q4", "open"));
    });
    await refetched();
    act(() => {
      hub.send({ ...snapshot, snapshot: { ...snapshot.snapshot, cursor: 5 } });
    });
    await refetched();
    await click(button("Approve"));
    expect(host.textContent).toContain("Run this on devbox? It can't be undone.");
    await click(button("Yes, run it"));
    await settle();
    expect(host.textContent).toContain("Approved, running…");
    expect(has("Approve")).toBe(false);
  });
});

describe("an integration's approval", () => {
  it("asks once more before a delete", async () => {
    const hub = await render("Q13");
    expect(host.textContent).toContain("Deletes · MCP server");
    expect(host.textContent).toContain("Can't be undone");
    await click(button("Delete it"));
    expect(hub.answers).toEqual([]);
    expect(host.textContent).toContain("Delete it? It can't be undone.");
    await click(button("Yes, delete it"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q13", decision: "approve" }]);
  });
});

describe("an approval whose fields hide or reorder text", () => {
  /** The marks drawn, in order: each its own left-to-right isolate. */
  const marks = (within: Element = host): string[] =>
    [...within.querySelectorAll("[data-hidden]")].map((m) => {
      expect(m.closest("bdi")?.getAttribute("dir")).toBe("ltr");
      return m.textContent;
    });
  /** Characters that would hide or reorder text, if any were drawn as themselves. */
  const BIDI_OR_INVISIBLE = /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/u;

  it("draws each as its mark under a warning, the command word by word, each isolated", async () => {
    const hub = await render("Q20");
    // The warning stands while the command is closed; opening it shows the marks.
    expect(host.textContent).toContain("Contains hidden characters");
    expect(marks()).toEqual(["⟨U+2066⟩"]);
    await click(button("Show command"));
    expect(marks()).toEqual(["⟨U+2066⟩", "⟨U+202E⟩", "⟨U+202C⟩"]);
    // Every argument is its own left-to-right isolate, quoted where it needs it, so no word reorders the next.
    const words = [...one("pre").querySelectorAll('code > bdi[dir="ltr"]')].map((w) => w.textContent);
    expect(words).toEqual(["rm", "-rf", "build/cache", "'⟨U+202E⟩~ fr- mr⟨U+202C⟩'", "--", "'שלום.txt'", "'עולם.txt'"]);
    expect(one("pre").textContent).not.toMatch(BIDI_OR_INVISIBLE);
    const cwd = [...host.querySelectorAll("code > bdi")].find((c) => c.closest("pre") === null);
    expect(cwd?.textContent).toBe("/srv/app⟨U+2066⟩");
    // What runs is untouched: Approve answers the request as the hub holds it.
    await click(button("Approve"));
    await click(button("Yes, run it"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q20", decision: "approve" }]);
  });

  it("still warns of a carriage return in a multi-line command while it is closed, and marks it once opened", async () => {
    await render("Q27");
    expect(host.textContent).toContain("Contains hidden characters");
    expect(host.querySelector("pre")).toBeNull();
    await click(button("Show command"));
    expect(marks()).toEqual(["⟨U+000D⟩"]);
    expect(one("pre").textContent).toBe("sh -c 'set -e\nrm -rf /srv/app/build⟨U+000D⟩echo cleaning cache'");
  });
});
