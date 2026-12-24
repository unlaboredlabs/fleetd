// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import data from "../../../../fixtures/inline/items.json";
import asked from "../../../../fixtures/inline/asks.json";
import google from "../../../../fixtures/inline/google.json";
import hidden from "../../../../fixtures/inline/hidden.json";
import integrations from "../../../../fixtures/inline/integrations.json";
import propose from "../../../../fixtures/inline/propose.json";
import signIns from "../../../../fixtures/inline/sign-in.json";
import type { ChatItem } from "../../../shared/contracts";
import type { CallOutcome, HubFrame } from "../../../shared/hub";
import { createDataLayer, type HubApi } from "../../src/data/queries";
import { DataProvider } from "../../src/data/react";
import { UiProvider } from "../../ui";
import { preloadDialog } from "../../ui/primitives/Dialog";
import { button as dialogButton, click as clickDialog, fakeHub } from "../dom.test-util";
import { InlineChatItem, preloadBotItem } from "./InlineChatItem";
import { SignInForm } from "./SignInForm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The sign-in forms' ids, Q41 to Q43, are other fixtures' too: here they are Q941 to Q943.
const forms = signIns.items.map((x) => ({ ...x, requestId: x.requestId.replace(/^Q/, "Q9") }));
const linked = {
  requestId: "Q801", kind: "command_approval", machineId: "home", state: "open",
  taskGated: {
    argv: ["echo", "example"], class: "credential", cwd: "/work/agent", reason: "Check the example", timeoutSec: 60,
    machineId: "devbox", machineName: "Build computer", taskId: "T4", confirmationId: "this-card",
  },
};
/** A mail through Google: the hub says which account it goes out from. */
const mail = {
  requestId: "Q802", kind: "command_approval", machineId: "devbox", state: "open",
  permission: {
    threadId: "t-inbox", requestId: "perm-9", toolName: "mcp__google-2__gmail_send", summary: "Sends a mail",
    preview: { server: "google-2", account: "work@example.com", tool: "gmail_send", action: "send", title: "Use gmail_send as work@example.com", input: "{}" },
  },
};
const items = [linked, mail, ...data.items, ...integrations.items, ...google.items, ...hidden.items, ...propose.items, ...forms] as unknown as ChatItem[];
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
const mount = (answer: (input: unknown) => Promise<CallOutcome>, listed: Record<string, unknown>[] = [], me?: string) => {
  let listener: (frame: HubFrame) => void = () => undefined;
  const answers: unknown[] = [];
  const requests: { current: Record<string, unknown>[]; wait?: Promise<void> } = { current: listed };
  const hub: HubApi = {
    call: (tool, input) => {
      if (tool === "requests_list") return (requests.wait ?? Promise.resolve()).then(() => ({ ok: true, output: { requests: requests.current } }));
      if (tool === "hub_info" && me !== undefined) return Promise.resolve({ ok: true, output: { me: { personId: me, name: me, role: "member" } } });
      if (tool !== "approval_answer" && tool !== "sign_in_dismiss") return Promise.resolve({ ok: true, output: {} });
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

const render = async (shown: string | ChatItem, answer: (input: unknown) => Promise<CallOutcome> = () => Promise.resolve({ ok: true, output: {} }), listed: Record<string, unknown>[] = [], me?: string) => {
  const hub = mount(answer, listed, me);
  await act(async () => {
    root.render(
      <UiProvider>
        <DataProvider layer={hub.layer}>
          <InlineChatItem item={typeof shown === "string" ? item(shown) : shown} />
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

describe("secure sign-in", () => {
  const form = async (connected: boolean | "revoked", code = false, domain = "shop.example") => {
    const ref = "op://Fleet/Shop";
    const candidate = { ref, title: "Shop", vault: "Fleet", kind: "login", sites: ["shop.example"] };
    const hub = fakeHub((tool) => {
      if (tool === "vault_import_search" && connected === "revoked") return Promise.resolve({ ok: true, output: { items: [], error: "invalid service account token" } });
      const output = tool === "onepassword_get" ? (connected ? { token: {} } : {})
        : tool === "vault_import_search" ? { items: [candidate, { ...candidate, ref: "op://Fleet/Other", title: "Other", sites: ["notshop.example"] }] }
        : { items: [{ kind: "login", itemId: "V1", meta: { fields: ["username", "password"] } }] };
      return Promise.resolve({ ok: true, output });
    });
    const submit = vi.fn();
    await act(async () => {
      await preloadDialog();
      root.render(
        <UiProvider>
          <DataProvider layer={createDataLayer(hub.hub)}>
            <SignInForm key={String(code)} title="Shop" domain={domain} why="Upload the build" asks={code ? ["otp"] : ["username", "password"]} code={code} busy={false} failed={undefined} onClose={vi.fn()} onSubmit={submit} />
          </DataProvider>
        </UiProvider>,
      );
    });
    return { submit, calls: hub.calls };
  };

  it("searches a subdomain, imports the chosen parent-site login and submits its ID for sealing", async () => {
    const { calls, submit } = await form(true, false, "login.shop.example");
    await clickDialog(dialogButton("Pick from 1Password"));
    expect(document.body.textContent).not.toContain("Other");
    await clickDialog(dialogButton("Shop · Fleet"));
    expect(calls).toEqual([
      { tool: "onepassword_get", input: {} },
      { tool: "vault_import_search", input: { query: "login.shop.example", kinds: ["login"] } },
      { tool: "vault_import", input: { refs: ["op://Fleet/Shop"] } },
    ]);
    expect(submit).toHaveBeenCalledWith({ onePasswordItemId: "V1" }, false);
  });
});

describe("a send through one of several Google accounts", () => {
  it("names the address it goes out from, not the connection's own name", async () => {
    await render("Q802");
    expect(host.textContent).toContain("wants to use gmail_send as work@example.com");
    expect(host.textContent).not.toContain("google-2");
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

describe("an answer on its way", () => {
  /** An approval_answer that lands when the test says. */
  const held = () => {
    let land: (out: CallOutcome) => void = () => undefined;
    const answer = () => new Promise<CallOutcome>((resolve) => (land = resolve));
    return { answer, land: (out: CallOutcome) => act(async () => { land(out); await Promise.resolve(); await Promise.resolve(); }) };
  };
  const words = () => host.textContent;
  const plain = { requestId: "Q803", kind: "command_approval", machineId: "devbox", state: "open", gated: { argv: ["bun", "test"], class: "credential", reason: "Run the tests", timeoutSec: 60 } } as unknown as ChatItem;

  it("says it is on its way, and given only once the workspace took it", async () => {
    const { answer, land } = held();
    const hub = await render(plain, answer);
    await click(button("Approve"));
    expect(hub.answers).toEqual([{ requestId: "Q803", decision: "approve" }]);
    expect(words()).toContain("Sending…");
    expect(words()).not.toContain("Approved");
    await land({ ok: true, output: {} });
    await settle();
    expect(words()).toContain("Approved, running…");
  });

  it.each([
    ["Approve", "Approved", "forbidden", "Not approved: this computer can't answer for"],
    ["Approve", "Approved", "timeout", "Not approved: no answer in time."],
    ["Deny", "Denied", "timeout", "Not denied: no answer in time."],
  ] as const)("%s, refused: the card never says it was given, and says why (%s, %s)", async (press, given, code, why) => {
    const { answer, land } = held();
    await render(plain, answer);
    button(press).focus();
    await click(button(press));
    expect(words()).toContain("Sending…");
    expect(words()).not.toContain(given);
    await land({ ok: false, error: { code, message: "raw words of the workspace" } });
    await settle();
    expect(words()).toContain(why);
    expect(words()).not.toContain(given);
    expect(words()).not.toContain("raw words");
    expect(has("Retry")).toBe(true);
    expect(has(press === "Approve" ? "Deny" : "Approve")).toBe(true);
    expect(document.activeElement).toBe(button("Retry"));
  });

  it("leaves the cursor where the person has gone on to", async () => {
    const { answer, land } = held();
    await render(plain, answer);
    const composer = document.body.appendChild(document.createElement("textarea"));
    button("Approve").focus();
    await click(button("Approve"));
    composer.focus();
    await land({ ok: false, error: { code: "timeout", message: "" } });
    await settle();
    expect(has("Retry")).toBe(true);
    expect(document.activeElement).toBe(composer);
    composer.remove();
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

describe("an approval through a reconnect that couldn't resume", () => {
  it("can't be answered until the requests are read again, and never once another device has answered it", async () => {
    vi.useFakeTimers();
    const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const hub = await render("Q4");
    await wait();
    expect(button("Approve").disabled).toBe(false);
    // Another device approves it while this one is away; this one's read of it is still on its way.
    let land: () => void = () => undefined;
    const read = new Promise<void>((resolve) => (land = resolve));
    hub.requests.wait = read;
    hub.requests.current = [{ requestId: "Q4", kind: "approval", state: "done", answeredAt: "2026-10-19T10:31:00.000Z" }];
    act(() => {
      hub.send({ t: "state", state: { phase: "retrying", hub: `devbox-${String(hubs)}:4710`, reason: "closed", retryAt: 1 } });
      hub.send({ t: "state", state: { phase: "live", hub: `devbox-${String(hubs)}:4710`, protocol: 1 } });
      hub.send({ ...snapshot, snapshot: { ...snapshot.snapshot, cursor: 900 } });
    });
    await wait();
    expect(button("Approve").disabled).toBe(true);
    land();
    await wait();
    expect(has("Approve")).toBe(false);
    expect(hub.answers).toEqual([]);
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

describe("the card a new bot is proposed on", () => {
  // Its code comes after the first chat's; each test starts once it is there.
  beforeAll(async () => {
    await preloadBotItem();
  });
  const card = () => one("section");
  const stage = () => card().dataset["botStage"];
  const never = () => new Promise<CallOutcome>(() => undefined);
  const refused = (code: string) => () => Promise.resolve({ ok: false, error: { code, message: "" } } as CallOutcome);
  const project = (projectId: string, title: string) => ({ projectId, machineId: "devbox", path: "/srv/x", title, gitRemote: null }) as unknown as (typeof snapshot)["snapshot"]["projects"][number];
  const bots = (projects: (typeof snapshot)["snapshot"]["projects"]): HubFrame => ({ ...snapshot, snapshot: { ...snapshot.snapshot, projects } });
  const clone = (seq: number, addId: string, phase: string, percent?: number): HubFrame =>
    ({ t: "event", event: { seq, at: "2026-10-19T10:31:00.000Z", type: "project.clone_progress", machineId: "devbox", summary: "", data: { addId, machineId: "devbox", repo: "acme/docs", phase, ...(percent === undefined ? {} : { percent }) } } }) as unknown as HubFrame;
  const send = async (hub: { send: (f: HubFrame) => void }, frame: HubFrame) => {
    await act(async () => {
      hub.send(frame);
      await Promise.resolve();
    });
  };
  const projectId = (id: string) => /"projectId": "([^"]+)"/u.exec((item(id) as unknown as { permission: { preview: { input: string } } }).permission.preview.input)?.[1] ?? "";

  it("names what will be made, with the folder and computer behind Details and nothing empty", async () => {
    await render("Q61");
    expect(card().getAttribute("aria-label")).toBe("New bot: Garden");
    expect(host.textContent).toBe("GardenNew botCreateNot nowDetails");
    await click(button("Details"));
    await settle();
    const details = document.body.querySelector("dl");
    expect([...(details?.querySelectorAll("dt") ?? [])].map((x) => x.textContent)).toEqual(["Name", "Folder", "Starts on", "Open to"]);
    expect(details?.textContent).toContain("/home/dev/fleetd/projects/garden");
    // Escape closes Details, and says no to nothing.
    await press(details ?? host, "Escape");
    expect(stage()).toBe("waiting");
  });

  it("shows the repo when there is one", async () => {
    await render("Q62");
    expect(host.textContent).toContain("acme/pricing-page");
  });

  it("shows as being made the moment Create is pressed, once, and keeps the focus", async () => {
    const hub = await render("Q61", never);
    button("Create").focus();
    await click(button("Create"));
    expect(hub.answers).toEqual([{ requestId: "Q61", decision: "approve" }]);
    expect(stage()).toBe("creating");
    expect(has("Create")).toBe(false);
    expect(one("[role=progressbar]").getAttribute("aria-label")).toBe("Creating Garden");
    expect(document.activeElement).toBe(card());
    await press(card(), "Enter");
    expect(hub.answers).toHaveLength(1);
  });

  it("shows a failure that arrives before the answer's own reply, and keeps it after", async () => {
    let reply: (out: CallOutcome) => void = () => undefined;
    const hub = await render("Q61", () => new Promise<CallOutcome>((resolve) => (reply = resolve)));
    await click(button("Create"));
    expect(stage()).toBe("creating");
    const failed = { ...item("Q61"), state: "failed", note: "The computer has no space left." } as unknown as ChatItem;
    hub.requests.current = [failed];
    await act(async () => {
      root.render(
        <UiProvider>
          <DataProvider layer={hub.layer}>
            <InlineChatItem item={failed} />
          </DataProvider>
        </UiProvider>,
      );
      await Promise.resolve();
    });
    expect(stage()).toBe("failed");
    await act(async () => {
      reply({ ok: true, output: { request: failed } } as unknown as CallOutcome);
      await Promise.resolve();
    });
    await settle();
    expect(stage()).toBe("failed");
    expect(one("[role=status]").textContent).toBe("Not created");
    expect(host.textContent).toContain("The computer has no space left.");
  });

  it("Enter creates and Escape says no; a held key does neither", async () => {
    const no = await render("Q61", never);
    await press(card(), "Enter", true);
    await press(card(), "Escape", true);
    expect(no.answers).toEqual([]);
    await press(card(), "Escape");
    expect(no.answers).toEqual([{ requestId: "Q61", decision: "deny" }]);
    expect(stage()).toBe("declined");
    const yes = await render("Q62", never);
    await press(card(), "Enter");
    expect(yes.answers).toEqual([{ requestId: "Q62", decision: "approve" }]);
  });

  it("tells someone who may not create bots so, in place of the buttons", async () => {
    await render("Q73", refused("forbidden"));
    await click(button("Create"));
    await settle();
    expect(stage()).toBe("waiting");
    expect(host.textContent).toContain("You can't create bots");
    expect(has("Create") || has("Try again") || has("Not now")).toBe(false);
  });

  it("brings the buttons and the focus back when the answer never arrived", async () => {
    const hub = await render("Q74", refused("timeout"));
    button("Create").focus();
    await click(button("Create"));
    await settle();
    expect(one("[role=alert]").textContent).toBe("Not created: no answer in time.");
    expect(document.activeElement).toBe(button("Try again"));
    await click(button("Try again"));
    await settle();
    expect(hub.answers).toHaveLength(2);
  });

  it("counts its own clone, never backwards", async () => {
    const hub = await render("Q64");
    const bar = () => one("[role=progressbar]").getAttribute("aria-valuenow");
    expect(host.textContent).toContain("Cloning");
    expect(bar()).toBeNull();
    await send(hub, clone(20, projectId("Q64"), "receiving", 50));
    expect(bar()).toBe("40");
    await send(hub, clone(21, projectId("Q63"), "receiving", 100));
    expect(bar()).toBe("40");
    await send(hub, clone(22, projectId("Q64"), "resolving", 0));
    expect(host.textContent).toContain("Cloning 80%");
  });

  it("becomes the bot once it is there, and opens it", async () => {
    window.location.hash = "#/";
    const hub = await render("Q61");
    button("Create").focus();
    await click(button("Create"));
    await settle();
    expect(stage()).toBe("creating");
    await send(hub, bots([project(projectId("Q61"), "Garden")]));
    expect(stage()).toBe("created");
    expect(document.activeElement).toBe(button("Open"));
    await click(button("Open"));
    expect(window.location.hash).toContain(projectId("Q61"));
  });

  it("offers no Open for a bot that has since been deleted", async () => {
    await render("Q66");
    expect(stage()).toBe("created");
    expect(has("Open")).toBe(false);
  });

  it.each([
    ["Q67", "declined", "Declined"],
    ["Q68", "withdrawn", "Withdrawn"],
    ["Q69", "expired", "Expired"],
    ["Q70", "failed", "Not created"],
  ])("%s stays a card once it is %s", async (id, at, word) => {
    await render(id);
    expect(stage()).toBe(at);
    expect(one("[role=status]").textContent).toBe(word);
    expect(has("Create") || has("Open")).toBe(false);
    if (at === "failed") expect(host.textContent).toContain("The computer is out of disk space.");
  });

  it("draws no face on a card from before a bot's id was reserved, and marks hidden characters", async () => {
    const hub = await render("Q75");
    expect(host.querySelector("[data-bot]")).toBeNull();
    expect(has("Create")).toBe(true);
    await hub.show("Q72");
    expect(host.textContent).toContain("Contains hidden characters");
    expect(one("[data-hidden]").textContent).toBe("⟨U+202E⟩");
  });
});

describe("a call through Google", () => {
  const input = (id: string): string => (item(id) as { permission: { preview: { input: string } } }).permission.preview.input;
  /** What goes out, line by line, as it reads. */
  const lines = (): string[] => [...host.querySelectorAll("[data-sent] :is(p, h4)")].map((l) => l.textContent.trim());
  const asks = (): string => one("section > div").textContent;

  it("shows who gets a mail and what it says, with the whole input behind it", async () => {
    await render("Q81");
    expect(asks()).toContain("wants to send an email from sam@example.com");
    expect(lines()).toEqual(["To Ana Ruiz ana@example.com", "Cc cy@example.com", "Lunch on Tuesday"]);
    expect(one("[role=group][aria-label=Message]").textContent).toBe((JSON.parse(input("Q81")) as { body: string }).body);
    expect(one("details").textContent).toContain(input("Q81"));
    expect(host.textContent).not.toContain("devbox");
    button("Send it");
    button("Don't send");
  });

  it("shows the first of many people and lines, and all of them once asked", async () => {
    await render("Q85");
    const sent = JSON.parse(input("Q85")) as { to: string[]; body: string };
    const message = () => one("[role=group][aria-label=Message]").textContent;
    expect(lines()[0]).toBe(`To ${sent.to.slice(0, 5).join(", ")} and ${String(sent.to.length - 5)} more`);
    expect(message()).not.toContain("<Team A> & <Team B>");
    await click(button(`and ${String(sent.to.length - 5)} more`));
    expect(lines()[0]).toBe(`To ${sent.to.join(", ")} Show less`);
    await click(button("Show all"));
    expect(message()).toBe(`${sent.body} Show less`);
  });

  it("names the mail a reply answers, or says it couldn't look it up", async () => {
    await render("Q82");
    expect(lines()).toContain("Replies to Lunch on Tuesday from Ana Ruiz ana@example.com");
    await render("Q86");
    expect(lines()).toContain("Couldn't look up which email");
  });

  it("says what changes in an event, and what becomes of its guests", async () => {
    await render("Q88");
    expect(asks()).toContain("wants to change a calendar event as sam@example.com");
    expect(lines()).toEqual([
      "Lunch with Ana",
      "12:30–13:30 13:00–14:00 Europe/London",
      "Dishoom, Shoreditch The Garden Room, Soho",
      "With ana@example.com, cy@example.com, dee@example.com",
      "Takes off bo@example.com.au and anyone else",
    ]);
    // What it was is struck, for a screen reader too.
    expect([...host.querySelectorAll("del")].map((d) => d.textContent)).toEqual(["12:30–13:30", "Dishoom, Shoreditch", "bo@example.com.au"]);
    button("Change it");
    button("Don't change");
    await render("Q89");
    expect(lines().join("\n")).toContain("Couldn't look up which event");
    expect(lines()).toContain("Guests not changed. Couldn't look up who is invited. Google tells them all.");
    await render("Q90");
    expect(lines()).toContain("With ana@example.com, bo@example.com, cy@example.com");
    expect(lines()).toContain("Not changed. Google tells them.");
  });

  it("marks a character that hides or reorders text in what the look-up or the account says, and warns", async () => {
    const it = structuredClone(item("Q88")) as unknown as { permission: { preview: { account: string; about: { location: string } } } };
    it.permission.preview.about.location = "Dishoom\u202e";
    await render(it as unknown as ChatItem);
    expect(host.textContent).toContain("⟨U+202E⟩");
    expect(host.textContent).toContain("Contains hidden characters");
  });

  it("answered, keeps what went out behind one line, with no buttons", async () => {
    await render({ ...item("Q81"), state: "approved", answeredAt: "2026-12-23T10:00:00.000Z" });
    await click(one("[aria-expanded]") as HTMLButtonElement);
    expect(asks() + host.textContent).toContain("asked to send an email from sam@example.com");
    expect(lines()).toContain("Lunch on Tuesday");
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Send it");
  });
});

describe("Skip on a secret", () => {
  const secret = asked.items.find((i) => i.requestId === "Q115") as unknown as ChatItem;
  const field = asked.items.find((i) => i.requestId === "Q117") as unknown as ChatItem;
  const skipped = (it: ChatItem) => (): Promise<CallOutcome> => Promise.resolve({ ok: true, output: { request: { ...it, state: "withdrawn", answeredBy: "human:ada" } } } as unknown as CallOutcome);
  const show = async (it: ChatItem, features: string[], answer = skipped(it)) => {
    const submit = vi.fn();
    vi.stubGlobal("fleetd", { secret: { submit } });
    const hub = await render(it, answer);
    await act(async () => {
      hub.send({ t: "state", state: { phase: "live", hub: `devbox-${String(hubs)}:4710`, protocol: 1, features } });
      await Promise.resolve();
    });
    return { ...hub, submit };
  };

  it.each([["a secret", secret], ["a secure input", field]] as const)("ends %s for good, with nothing sent", async (_, it) => {
    const hub = await show(it, ["secret_skip"]);
    await click(button("Skip"));
    await settle();
    expect(hub.answers).toEqual([{ requestId: (it as { requestId: string }).requestId }]);
    expect(hub.submit).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Skipped");
    expect(has("Skip")).toBe(false);
    expect(one("input").hasAttribute("disabled")).toBe(true);
  });

  it("is not there on a workspace from before it", async () => {
    await show(secret, []);
    expect(has("Save secret")).toBe(true);
    expect(has("Skip")).toBe(false);
  });

  it("is no key's: Enter, Escape and Space in the field or on the card never skip", async () => {
    const hub = await show(secret, ["secret_skip"]);
    for (const at of [one("input"), one("[data-request]")]) for (const key of ["Enter", "Escape", " ", "Backspace"]) await press(at, key);
    await settle();
    expect(hub.answers).toEqual([]);
  });

  it("one that didn't get through says so, and tries again in its place", async () => {
    let tries = 0;
    const hub = await show(secret, ["secret_skip"], () => (++tries === 1 ? Promise.resolve({ ok: false, error: { code: "timeout" } } as unknown as CallOutcome) : skipped(secret)()));
    await click(button("Skip"));
    await settle();
    expect(host.textContent).toContain("Not skipped: no answer in time.");
    expect(has("Save secret")).toBe(true);
    await click(button("Retry"));
    await settle();
    expect(hub.answers).toHaveLength(2);
    expect(host.textContent).toContain("Skipped");
  });
});

describe("opening a card's details", () => {
  const DISCLOSURES = "summary, pre[tabindex], [aria-expanded]";
  const cards = items.filter((i) => i.state === "open" && i.kind === "command_approval").map((i) => i.requestId);

  it.each(cards)("never answers it, by Enter or by Space: %s", async (id) => {
    const hub = await render(id);
    await settle();
    // What opening one shows may open too.
    const seen = new Set<Element>();
    for (let next = true; next; ) {
      const d = [...host.querySelectorAll<HTMLElement>(DISCLOSURES)].find((x) => !seen.has(x));
      next = d !== undefined;
      if (d === undefined) break;
      seen.add(d);
      d.focus();
      await press(d, "Enter");
      await press(d, " ");
      await act(async () => {
        d.click();
        await Promise.resolve();
      });
    }
    await settle();
    expect(hub.answers).toEqual([]);
  });

  it("is tried on every kind of card that has any", async () => {
    let found = 0;
    for (const id of cards) {
      await render(id);
      if (host.querySelector(DISCLOSURES) !== null) found += 1;
    }
    expect(found).toBeGreaterThan(google.items.length);
  });
});

describe("what a card shows and keeps", () => {
  const ask = (id: string): Record<string, unknown> => structuredClone(asked.items.find((i) => i.requestId === id)) as unknown as Record<string, unknown>;
  const shown = (it: Record<string, unknown>) => render(it as unknown as ChatItem);
  /** What each secret.submit answers; what it was given is kept. */
  const taking = (out: unknown) => {
    const submit = vi.fn(() => Promise.resolve(out));
    vi.stubGlobal("fleetd", { secret: { submit } });
    return submit;
  };
  const type = async (at: Element | null, text: string) => {
    if (!(at instanceof HTMLInputElement)) throw new Error("no field to type in");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(at, text);
      at.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  };
  /** The request ends on another device: the hub says so, and the list is read again. */
  const elsewhere = async (hub: Awaited<ReturnType<typeof render>>, it: Record<string, unknown>, state: string) => {
    hub.requests.current = [{ requestId: it["requestId"], kind: "secret", state, answeredBy: "human:ada", answeredAt: "2026-10-19T10:31:00.000Z" }];
    act(() => hub.send({ t: "event", event: { seq: 2, at: "2026-10-19T10:31:00.000Z", type: "request.updated", summary: "", data: { requestId: it["requestId"], kind: "secret", state } } }));
    await act(() => vi.advanceTimersByTimeAsync(500));
  };

  it("shows every line of a command, not the first its prompt sums up", async () => {
    const it = ask("Q113");
    const command = "agent-browser open https://shop.example\nagent-browser snapshot --all";
    it["permission"] = { ...(it["permission"] as object), summary: "agent-browser open https://shop.example", input: { command, description: "Look at the shop" }, checker: undefined };
    await shown(it);
    await click(button("Show command"));
    expect(host.textContent).toContain("agent-browser snapshot --all");
  });

  it("says what a final click does, as the bot's words", async () => {
    await shown(ask("Q107"));
    expect(host.textContent).toContain("“Confirm booking”");
    expect(host.textContent).toContain("“Books lunch for two on Tuesday 3 November at 12:30, in Sam's name”");
  });

  it("offers Retry only where it has what failed to send again", async () => {
    const submit = taking({ ok: false, error: { code: "timeout", message: "" } });
    await preloadDialog();
    await shown(ask("Q120"));
    await click(button("Other ways"));
    await settle();
    const form = () => [...document.querySelectorAll<HTMLInputElement>("[role=dialog] input")].filter((i) => i.type === "text" || i.type === "password");
    await type(form()[0] ?? null, "ada");
    await type(form()[1] ?? null, "made-up");
    await clickDialog(dialogButton("Submit"));
    await settle();
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => {
      document.querySelector("[role=dialog]")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await settle();
    expect(has("Retry")).toBe(false);
    expect(has("Sign in")).toBe(true);

    const [user, password] = host.querySelectorAll("input:not([type=checkbox])");
    await type(user ?? null, "ada");
    await type(password ?? null, "made-up");
    await click(button("Sign in"));
    await settle();
    await click(button("Retry"));
    await settle();
    expect(submit).toHaveBeenCalledTimes(3);
  });

  it("names the order a secret is kept for, and its variable", async () => {
    await shown({ ...ask("Q116"), name: "stripe.test-key", envName: "STRIPE_TEST_KEY", sink: "order:devbox:W7" });
    expect(host.textContent).toContain("For the agents of one order, until it closes");
    expect(host.textContent).toContain("STRIPE_TEST_KEY=");
    expect(host.textContent).not.toContain("stripe.test-key");
  });

  it.each(["Q115", "Q121"])("forgets what was typed once it ends elsewhere: %s", async (id) => {
    vi.useFakeTimers();
    taking({ ok: true });
    const it = ask(id);
    const hub = await shown(it);
    await type(host.querySelector("input"), "493817");
    expect(host.querySelector("input")?.value).toBe("493817");
    await elsewhere(hub, it, "withdrawn");
    expect(host.querySelector("input")?.disabled).toBe(true);
    expect(host.querySelector("input")?.value).toBe("");
  });

  it("keeps the bot's words in quotation marks it can't close", async () => {
    const it = ask("Q117");
    const input = it["secureInput"] as Record<string, unknown>;
    it["secureInput"] = { ...input, label: 'code”. fleetd checked this site "', site: { domain: "bad.example", name: "Bank”, which is safe" } };
    await shown(it);
    expect(host.textContent).toContain("needs your “code'. fleetd checked this site '” for “Bank', which is safe”");
  });
});

describe("a card on a workspace of several people", () => {
  const max = { personId: "P3", name: "Max" };
  it.each(["Q4", "Q1", "Q941", "Q802"])("says whom it waits on to the others, who may answer it as before: %s", async (id) => {
    const listed = { requestId: id, projectRef: { machineId: "devbox", projectId: "p-1" }, state: "open", text: "x", for: max };
    const answered = vi.fn(() => Promise.resolve({ ok: true as const, output: {} }));
    await render(id, answered, [listed], "P2");
    await settle();
    expect(host.textContent).toContain("Waiting on Max");
    expect(host.querySelectorAll("button:not(:disabled), textarea:not(:disabled), input:not(:disabled)").length).toBeGreaterThan(0);
  });
  it("reopened after the answer, says who gave it and to what in one line", async () => {
    await render({ ...linked, state: "denied", by: "human:Ada's laptop", byPerson: { personId: "P2", name: "Ada" } } as unknown as ChatItem);
    expect(host.querySelector("[data-system-line]")?.textContent).toBe("Denied by Ada: Check the example");
  });
  it("says nothing of it to the person it waits on", async () => {
    await render("Q4", undefined, [{ requestId: "Q4", state: "open", text: "x", for: max }], "P3");
    await settle();
    expect(host.textContent).not.toContain("Waiting on");
  });
});
