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
import type { CallOutcome, HubFrame, SecretOutcome } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { InlineChatItem } from "./InlineChatItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The sign-in forms' ids, Q41 to Q43, are other fixtures' too: here they are Q941 to Q943.
const forms = signIns.items.map((x) => ({ ...x, requestId: x.requestId.replace(/^Q/, "Q9") }));
const items = [...data.items, ...integrations.items, ...hidden.items, ...propose.items, ...forms] as unknown as ChatItem[];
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
  it("still asks when its row comes back after the chat list dropped it, without taking focus", async () => {
    const hub = await render("Q4");
    await click(button("Approve"));
    await hub.show(null);
    act(() => document.body.focus());
    await hub.show("Q4");
    expect(has("Yes, run it")).toBe(true);
    expect(host.contains(document.activeElement)).toBe(false);
  });
});

describe("a focused approval", () => {
  it("approves on Enter without a second ask when it can be undone", async () => {
    const hub = await render("Q10");
    const card = one("section");
    act(() => card.focus());
    await press(card, "Enter");
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q10", decision: "approve" }]);
  });

  it("denies on Esc", async () => {
    const hub = await render("Q10");
    const card = one("section");
    act(() => card.focus());
    await press(card, "Escape");
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q10", decision: "deny" }]);
    expect(host.textContent).toContain("Denied, nothing ran");
  });
});

describe("a first visit", () => {
  it("names the lead and the site, allows the site, and folds to it (F1838)", async () => {
    const hub = await render("Q50");
    expect(host.textContent).toContain("First visit");
    expect(host.textContent).toContain("The lead wants to open duckduckgo.com");
    expect(host.textContent).not.toContain("An agent");
    const allow = [...host.querySelectorAll("button")].find((b) => b.textContent === "Allow this site");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Not now")).toBe(true);
    expect(allow).toBeDefined();
    act(() => allow?.click());
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q50", decision: "approve" }]);
    // Folded to its label: only how it went; what it was about is its name.
    expect(one("button[aria-expanded]").textContent).toBe("Allowed");
    expect(one("[data-system-line]").getAttribute("aria-label")).toContain("duckduckgo.com");
  });
});

describe("a failed answer", () => {
  it("is one plain line with Retry, never the hub's message", async () => {
    let fail = true;
    const hub = await render("Q10", () =>
      Promise.resolve(fail ? { ok: false, error: { code: "failed", message: '{"requestId":"Q10"} exploded' } } : { ok: true, output: {} }),
    );
    await click(button("Approve"));
    await settle();
    const alert = host.querySelector("[role=alert]");
    expect(alert?.textContent).toBe("Not approved: something went wrong.Retry");
    expect(host.textContent).not.toContain("exploded");
    fail = false;
    await click(button("Retry"));
    await settle();
    expect(hub.answers).toHaveLength(2);
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(one("button[aria-expanded]").textContent).toBe("Approved");
    expect(one("[data-system-line]").getAttribute("aria-label")).toContain("The lead wanted to use Edit");
  });

  it("ends a wait that never answers, instead of spinning for ever", async () => {
    vi.useFakeTimers();
    await render("Q10", () => new Promise(() => undefined));
    await click(button("Approve"));
    expect(button("Approve").disabled).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Not approved: no answer in time.Retry");
    expect(button("Approve").disabled).toBe(false);
  });
});

describe("a secret save", () => {
  const type = async (value: string) => {
    const field = one("input[type=password]") as HTMLInputElement;
    await act(async () => {
      // React tracks the value it last set; the native setter makes the change one it sees, as typing does.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    return field;
  };

  it("keeps what was typed until it is saved, so Retry sends it again", async () => {
    const sent: string[] = [];
    let outcome: SecretOutcome = { ok: false, error: { code: "machine_offline", message: "devbox (machine_offline): node not connected" } };
    vi.stubGlobal("fleetd", { secret: { submit: (_hub: string, r: { value: string }) => (sent.push(r.value), Promise.resolve(outcome)) } });
    const hub = await render("Q1");
    await type("sk_test_123");
    await click(button("Save secret"));
    await settle();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Not saved: devbox is offline.Retry");
    expect((one("input[type=password]") as HTMLInputElement).value).toBe("sk_test_123");
    // The chat list drops the row and brings it back: the value and the failure are still there.
    await hub.show(null);
    await hub.show("Q1");
    expect((one("input[type=password]") as HTMLInputElement).value).toBe("sk_test_123");
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Not saved: devbox is offline.Retry");

    outcome = { ok: true, fingerprint: "ab12cd34" };
    await click(button("Retry"));
    await settle();
    expect(sent).toEqual(["sk_test_123", "sk_test_123"]);
    expect(host.textContent).toContain("Secret saved");
    expect(host.textContent).not.toContain("ab12cd34");
  });

  it("stops saying Saving… when the save throws", async () => {
    vi.stubGlobal("fleetd", { secret: { submit: () => Promise.reject(new Error("ipc gone")) } });
    await render("Q1");
    await type("sk_test_123");
    await click(button("Save secret"));
    await settle();
    expect(has("Saving…")).toBe(false);
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Not saved: something went wrong.Retry");
  });
});

describe("an answered item", () => {
  it("is folded to a label of how it went, with nothing of the card, that opens back up to the whole card", async () => {
    await render("Q5");
    const fold = one("button[aria-expanded]") as HTMLButtonElement;
    expect(fold.textContent).toBe("Approved, ran in 12s");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("Clear the staging CDN cache");
    expect(host.textContent).not.toContain("purged 412 objects");
    await click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("purged 412 objects");
  });
});

describe("a command's card", () => {
  const toggle = (): HTMLButtonElement => one("section > div button[aria-expanded]") as HTMLButtonElement;

  it("leads with the reason, the risk, where it runs and the answers; one click shows the whole command, another hides it", async () => {
    const hub = await render("Q4");
    const text = host.textContent;
    expect(text).toContain("Run the database migration on the staging box");
    expect(text).toContain("Can't be undone");
    expect(text).toContain("on devbox in /srv/storefront · stops after 10 min");
    expect(has("Approve")).toBe(true);
    expect(has("Deny")).toBe(true);
    expect(host.querySelector("pre")).toBeNull();
    expect(text).not.toContain("pnpm run migrate");
    expect(toggle().textContent).toBe("Show command");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");

    await click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().textContent).toBe("Hide command");
    expect(one("pre").textContent).toBe("pnpm run migrate --env staging");

    // A key on the row is the row's: Enter there never approves.
    await press(toggle(), "Enter");
    await settle();
    expect(hub.answers).toEqual([]);

    await click(toggle());
    expect(toggle().textContent).toBe("Show command");
    expect(host.querySelector("pre")).toBeNull();
  });

  it("opens closed on every card, whatever the last one was", async () => {
    const hub = await render("Q4");
    await click(toggle());
    expect(host.querySelector("pre")).not.toBeNull();
    await hub.show("Q7");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("pre")).toBeNull();
  });

  it("once answered, opens back up with the command hidden and the output shown", async () => {
    await render("Q5");
    await click(one("button[aria-expanded]") as HTMLButtonElement);
    const text = host.textContent;
    expect(text).toContain("Clear the staging CDN cache; each purge is billed");
    expect(text).toContain("Costs money");
    expect(text).toContain("on devbox · stops after 2 min");
    expect(text).toContain("purged 412 objects");
    expect(toggle().textContent).toBe("Show command");
    expect([...host.querySelectorAll("pre")].map((p) => p.textContent)).toEqual(["purged 412 objectsdone in 3.1s"]);
    await click(toggle());
    expect([...host.querySelectorAll("pre")].map((p) => p.textContent)).toEqual(["./scripts/purge-cdn.sh --all", "purged 412 objectsdone in 3.1s"]);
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
  const OFFLINE = "Not run: devbox's node was offline when you approved. Approve again once it is online.";

  it("shows it open again with why, never the approval it no longer has", async () => {
    vi.useFakeTimers();
    seq = 1;
    const hub = await render("Q10");
    hub.requests.current = [request("Q10", "open")];
    act(() => {
      hub.send(updated("Q10", "open"));
    });
    await refetched();
    await click(button("Approve"));
    await settle();
    expect(one("button[aria-expanded]").textContent).toBe("Approved");
    expect(one("[data-system-line]").getAttribute("aria-label")).toContain("The lead wanted to use Edit");

    // The hub approved it, then reopened it: new evidence, no answeredAt.
    hub.requests.current = [request("Q10", "approved", undefined, "2026-10-19T10:31:00.000Z")];
    act(() => {
      hub.send(updated("Q10", "approved"));
    });
    await refetched();
    hub.requests.current = [request("Q10", "open", OFFLINE)];
    act(() => {
      hub.send(updated("Q10", "open"));
    });
    await refetched();
    expect(host.textContent).not.toContain("ApprovedThe lead wanted to use Edit");
    expect(host.textContent).toContain(OFFLINE);
    expect(button("Approve again").disabled).toBe(false);
  });

  it("shows it open again when the reopen says what it said before, and both land in one refetch", async () => {
    vi.useFakeTimers();
    seq = 1;
    const hub = await render("Q7");
    hub.requests.current = [request("Q7", "open", OFFLINE)];
    act(() => {
      hub.send(updated("Q7", "open"));
    });
    await refetched();
    await click(button("Approve again"));
    await click(button("Yes, run it"));
    await settle();
    expect(host.textContent).toContain("Approved, running…");

    // The node is still offline: approved and reopened with the same evidence, and the list reads the same as before.
    act(() => {
      hub.send(updated("Q7", "approved"));
      hub.send(updated("Q7", "open"));
    });
    await refetched();
    expect(host.textContent).not.toContain("Approved, running…");
    expect(button("Approve again").disabled).toBe(false);
  });

  it("shows it open again after a link drop, when the reopen in the gap says what it said before", async () => {
    vi.useFakeTimers();
    seq = 1;
    const hub = await render("Q7");
    hub.requests.current = [request("Q7", "open", OFFLINE)];
    act(() => {
      hub.send(updated("Q7", "open"));
    });
    await refetched();
    await click(button("Approve again"));
    await click(button("Yes, run it"));
    await settle();
    expect(host.textContent).toContain("Approved, running…");

    // The link drops; the hub approves and reopens it in the gap, saying the same, and its events are never sent.
    // The fresh snapshot's reread is the only news.
    act(() => {
      hub.send({ t: "state", state: { phase: "retrying", hub: `devbox-${String(hubs)}:4710`, reason: "The workspace stopped answering", retryAt: 0 } });
    });
    act(() => {
      hub.send({ t: "state", state: { phase: "live", hub: `devbox-${String(hubs)}:4710`, protocol: 1 } });
      hub.send({ ...snapshot, snapshot: { ...snapshot.snapshot, cursor: 50 } });
    });
    await refetched();
    expect(host.textContent).not.toContain("Approved, running…");
    expect(button("Approve again").disabled).toBe(false);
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

  it("keeps the answer when the requests read doesn't list the request (past the newest 100)", async () => {
    vi.useFakeTimers();
    seq = 1;
    const hub = await render("Q10");
    await click(button("Approve"));
    await settle();
    expect(one("button[aria-expanded]").textContent).toBe("Approved");
    expect(one("[data-system-line]").getAttribute("aria-label")).toContain("The lead wanted to use Edit");
    act(() => {
      hub.send(updated("Q10", "approved"));
    });
    await refetched();
    expect(one("button[aria-expanded]").textContent).toBe("Approved");
    expect(one("[data-system-line]").getAttribute("aria-label")).toContain("The lead wanted to use Edit");
    expect(has("Approve")).toBe(false);
  });

  it("drops a failed answer's line once the hub's view moves on", async () => {
    vi.useFakeTimers();
    seq = 1;
    const hub = await render("Q10", () => Promise.resolve({ ok: false, error: { code: "machine_offline", message: "node not connected" } }));
    hub.requests.current = [request("Q10", "open")];
    act(() => {
      hub.send(updated("Q10", "open"));
    });
    await refetched();
    await click(button("Approve"));
    await settle();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Not approved: devbox is offline.Retry");

    // Approved on another computer, then reopened: the old failure is not this card's news.
    hub.requests.current = [request("Q10", "approved", undefined, "2026-10-19T10:31:00.000Z")];
    act(() => {
      hub.send(updated("Q10", "approved"));
    });
    await refetched();
    hub.requests.current = [request("Q10", "open", OFFLINE)];
    act(() => {
      hub.send(updated("Q10", "open"));
    });
    await refetched();
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(button("Approve again").disabled).toBe(false);
  });
});

describe("an integration's approval", () => {
  it("shows the tool, the server and everything it sends, and answers in the act's words", async () => {
    const hub = await render("Q12");
    const text = host.textContent;
    expect(text).toContain("Sends · MCP server");
    expect(text).toContain("The lead wants to use send_message on crm");
    // The tool and the server are names, shown as code.
    expect([...host.querySelectorAll("code")].map((c) => c.textContent)).toEqual(expect.arrayContaining(["send_message", "crm"]));
    const everything = one("details");
    expect(everything.hasAttribute("open")).toBe(false);
    expect(everything.querySelector("summary")?.textContent).toBe("Everything it sends");
    expect(one("[data-tool=send_message]").textContent).toContain("Tuesday at 12:30 at the usual place? I'll book a table.");
    // No standing permission: the person answers this send, and only this one, in the act's words.
    expect(text).not.toMatch(/always/iu);
    expect(has("Approve")).toBe(false);
    expect(has("Don't send")).toBe(true);
    await click(button("Send it"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q12", decision: "approve" }]);
  });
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
  it("folds, once answered, to what was decided, and names who said so when", async () => {
    await render("Q14");
    const fold = one("button[aria-expanded]") as HTMLButtonElement;
    expect(fold.textContent).toBe("Approved: a send");
    expect(one("[data-system-line]").getAttribute("aria-label")).toMatch(/you approved at \d\d:\d\d/u);
  });
});

describe("a lead's proposal for a new bot", () => {
  it("shows what would be made, and a person's one tap answers it", async () => {
    const hub = await render("Q41");
    const text = host.textContent;
    expect(text).toContain("New bot");
    expect(text).toContain("The lead wants to create the bot “Pricing page”");
    expect(one("[data-proposal]").textContent).toBe("Repoacme/pricing-pageFolder/home/dev/src/pricing-page");
    expect(text).toContain("on devbox");
    // Never as any tool's use, and its whole input stays one click away.
    expect(text).not.toContain("wants to use");
    expect(one("details").querySelector("summary")?.textContent).toBe("Everything it sends");
    expect(has("Approve")).toBe(false);
    expect(has("Don't create")).toBe(true);
    await click(button("Create it"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q41", decision: "approve" }]);
  });
  it("says when a bot has no repo, and No is one tap too", async () => {
    const hub = await render("Q42");
    expect(one("[data-proposal]").textContent).toBe("RepoNoneFolder/home/dev/fleetd/projects/release-notes");
    await click(button("Don't create"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q42", decision: "deny" }]);
  });
  it("folds, once answered, to what was decided", async () => {
    const hub = await render("Q43");
    expect(one("button[aria-expanded]").textContent).toBe("Approved: a new bot");
    await hub.show("Q44");
    expect(one("button[aria-expanded]").textContent).toBe("Declined: a new bot");
    await hub.show("Q45");
    expect(one("button[aria-expanded]").textContent).toMatch(/^Approved, not created/u);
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

  it("shows a multi-line command on its lines, with no mark and no warning for its line breaks", async () => {
    await render("Q26");
    expect(host.textContent).not.toContain("Contains hidden characters");
    await click(button("Show command"));
    expect(marks()).toEqual([]);
    expect(one("pre").textContent).toBe("sh -c 'set -e\ncd /srv/app\ngit fetch origin\ngit tag -a v2.4.0 -m '\\''Release 2.4.0'\\'' origin/main\ngit push origin v2.4.0'");
  });

  it("still warns of a carriage return in a multi-line command while it is closed, and marks it once opened", async () => {
    await render("Q27");
    expect(host.textContent).toContain("Contains hidden characters");
    expect(host.querySelector("pre")).toBeNull();
    await click(button("Show command"));
    expect(marks()).toEqual(["⟨U+000D⟩"]);
    expect(one("pre").textContent).toBe("sh -c 'set -e\nrm -rf /srv/app/build⟨U+000D⟩echo cleaning cache'");
  });

  it("marks them in everything a tool sends", async () => {
    await render("Q21");
    expect(host.textContent).toContain("Contains hidden characters");
    const card = one("[data-tool=send_message]");
    expect(marks(card)).toEqual(expect.arrayContaining(["⟨U+200B⟩", "⟨U+2067⟩", "⟨U+2069⟩", "⟨U+2028⟩", "⟨U+E0049⟩", "⟨U+E0045⟩"]));
    expect(card.textContent).toContain("Ana Ruiz <ana@exa⟨U+200B⟩mple.com>");
    expect(card.textContent).not.toMatch(BIDI_OR_INVISIBLE);
  });

  it("shows accents, emoji, CJK, Arabic, Hebrew and Persian as written, with no warning", async () => {
    await render("Q22");
    expect(host.textContent).not.toContain("Contains hidden characters");
    expect(marks()).toEqual([]);
    const text = host.textContent;
    expect(text).toContain("Zoë Müller <zoe@example.com>");
    expect(text).toContain("שרה <sara@example.com>");
    expect(text).toContain("Réunion mardi · 会議 · اجتماع");
    expect(text).toContain("👋🏽 ❤\ufe0f 👩\u200d💻");
    expect(text).toContain("می\u200cخواهم");
  });
});

describe("a sign-in form", () => {
  it("dismisses from its card: the hub hears it once, and the card folds to Dismissed", async () => {
    const hub = await render("Q943", () => Promise.resolve({ ok: true, output: { request: { requestId: "Q943", state: "withdrawn", answeredBy: "human:ada" } } }));
    expect(has("Open")).toBe(true);
    await click(button("Dismiss"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q943" }]);
    expect(host.textContent).toContain("Dismissed");
    expect(has("Dismiss")).toBe(false);
    expect(has("Open")).toBe(false);
  });
  it("takes the authenticator secret instead of the code: Submit waits for one that makes codes, then sends it and saves it", async () => {
    const sent: { value: string; save: boolean }[] = [];
    vi.stubGlobal("fleetd", { secret: { submit: (_hub: string, r: { value: string; save: boolean }) => (sent.push({ value: r.value, save: r.save }), Promise.resolve({ ok: true, fingerprint: "ab12cd34" })) } });
    await render("Q942");
    await click(button("Open"));
    const dialog = (): HTMLElement => {
      const d = document.querySelector<HTMLElement>("[role=dialog]");
      if (d === null) throw new Error("no dialog");
      return d;
    };
    const submit = (): HTMLButtonElement => {
      const b = [...dialog().querySelectorAll("button")].find((x) => x.textContent.trim() === "Submit");
      if (b === undefined) throw new Error("no Submit");
      return b;
    };
    expect(dialog().textContent).toContain("Authenticator secret (optional)");
    // A code's form has no vault box: the secret is what it saves.
    expect(dialog().textContent).not.toContain("Securely save to Vault");
    expect(submit().disabled).toBe(true);
    const secret = dialog().querySelector("input[aria-label='authenticator secret']") as HTMLInputElement;
    const put = async (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(secret, value);
        secret.dispatchEvent(new Event("input", { bubbles: true }));
        await Promise.resolve();
      });
    await put("JBSWY3DP");
    expect(dialog().querySelector("[role=alert]")?.textContent).toContain("too short");
    expect(submit().disabled).toBe(true);
    await put("jbsw y3dp ehpk 3pxp");
    expect(dialog().querySelector("[role=alert]")).toBeNull();
    expect(submit().disabled).toBe(false);
    await click(submit());
    await settle();
    expect(sent).toEqual([{ value: JSON.stringify({ otp: "", totp: "jbsw y3dp ehpk 3pxp" }), save: true }]);
  });
  it("says why a Dismiss failed and retries it, not the form", async () => {
    const hub = await render("Q943", () => Promise.resolve({ ok: false, error: { code: "offline", message: "offline" } }));
    await click(button("Dismiss"));
    await settle();
    expect(host.textContent).toContain("Not dismissed: you're offline.");
    await click(button("Retry"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: "Q943" }, { requestId: "Q943" }]);
  });
});
