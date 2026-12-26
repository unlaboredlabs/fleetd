import { describe, expect, it } from "vitest";
import { previewOf } from "./chatView";
import { proposal, type ChatMessage, type ProjectChatState, type CommandApprovalItem, type HubEvent, type HumanRequest, type ProjectSummary, type ToolPreview } from "./desktop";
import { chatStatus } from "./chatStatus";
import { answerProblem, approvalOutcome, approvals, approvalView, botCard, botItemNow, chatList, endsElsewhere, lists, moreWords, needsMe, rowDot, rowLine, waitsOnOther, type Filter } from "./lists";
import { botOf } from "./botState";
import { pinFace } from "./pinnedGrid";
import { noPrefs } from "./prefs";
import { initial, reduce } from "./store";
import { exactRuns } from "./exact";

const AT = "2026-10-28T10:00:00Z";

const asked = (requestId: string, createdAt = AT): HumanRequest => ({
  requestId,
  kind: "approval",
  state: "open",
  projectRef: { machineId: "m1", projectId: "shop" },
  createdAt,
  text: "Deploy the fix",
});

// Its text as the workspace writes it for a command: every part of it is on the card already.
const gated = (requestId: string, createdAt = AT): HumanRequest => ({
  ...asked(requestId, createdAt),
  text: "Run vercel deploy --prod on m1 in /home/devbox/shop: Ship the checkout fix",
  gated: { argv: ["vercel", "deploy", "--prod"], class: "irreversible", reason: "Ship the checkout fix", timeoutSec: 600, cwd: "/home/devbox/shop" },
});

describe("approvals", () => {
  it("lists open approvals oldest first, without secrets", () => {
    const secret: HumanRequest = { ...asked("s1"), kind: "secret" };
    const out = approvals([gated("r2", "2026-10-28T11:00:00Z"), gated("r1"), secret, { ...gated("r3"), state: "approved" }]);
    expect(out.map((r) => r.requestId)).toEqual(["r1", "r2"]);
  });

  it("shows the linked computer, unshortened folder and whole command even past the clipped summary", () => {
    const argv = ["echo", "a".repeat(520), "last"];
    const cwd = "/home/devbox/work/writer";
    const view = approvalView({
      ...asked("Q1"), text: `Run echo ${argv[1]}`.slice(0, 500),
      taskGated: { taskId: "T4", machineId: "devbox", machineName: "Build computer", confirmationId: "this-card", argv, cwd, class: "credential", reason: "Check", timeoutSec: 60 },
    }, "Shop");
    const visible = view.fields.filter((f) => !f.more);
    expect(visible).toContainEqual(expect.objectContaining({ label: "On", value: "Build computer (devbox)" }));
    expect(visible).toContainEqual(expect.objectContaining({ label: "In", value: cwd }));
    expect(visible).toContainEqual(expect.objectContaining({ label: "Command", value: argv.join(" "), words: argv }));
    expect(view.fields.some((f) => f.label === "Asked")).toBe(false);
  });

  it("shows a multi-line command on its lines, warning only of a break that can hide or redraw text", () => {
    const script = (s: string): HumanRequest => ({ ...asked("r1"), gated: { argv: ["sh", "-c", s], class: "irreversible", reason: "Tag the release", timeoutSec: 60, cwd: "/srv/app" } });
    const plain = approvalView(script("set -e\ngit fetch origin\ngit push origin v2.4.0"), "storefront");
    expect(plain.hidden).toBe(false);
    const command = plain.fields.find((f) => f.label === "Command");
    expect(command?.words).toEqual(["sh", "-c", "'set -e\ngit fetch origin\ngit push origin v2.4.0'"]);
    // As the card draws it: the line breaks as written, no mark.
    const drawn = (command?.words ?? []).flatMap((w) => exactRuns(w, { lines: command?.lines === true, ltr: true }));
    expect(drawn.some((r) => r.mark)).toBe(false);
    expect(drawn.map((r) => r.text).join("")).toContain("set -e\ngit fetch origin");
    // A carriage return, a vertical tab, a form feed, NEL or a line separator still warns, the command closed or not.
    for (const c of ["\r", "\u000B", "\u000C", "\u0085", "\u2028", "\u2029"]) {
      expect(approvalView(script(`set -e\nrm -rf build${c}echo ok`), "storefront").hidden, JSON.stringify(c)).toBe(true);
    }
    expect(approvalView(script("set -e\necho \u200Bok"), "storefront").hidden).toBe(true);
  });
});

describe("a send through one of several Google accounts", () => {
  it("names the address it goes out from", () => {
    const view = approvalView(
      {
        ...asked("r1"),
        permission: {
          requestId: "p1",
          threadId: "t1",
          toolName: "mcp__google-2__gmail_send",
          summary: "Sends a mail",
          preview: { title: "Use gmail_send as work@example.com", input: "{}", server: "google-2", account: "work@example.com", tool: "gmail_send", action: "send" },
        },
      },
      "storefront",
    );
    expect(view.title).toBe("storefront wants to use gmail_send as work@example.com");
  });
});

describe("a lead's proposal for a new bot", () => {
  const card = (shown: Record<string, unknown>): HumanRequest => ({
    ...asked("r1"),
    text: "mcp__fleetd__project_propose: Proposes a new bot",
    permission: {
      requestId: "p1",
      threadId: "t1",
      toolName: "mcp__fleetd__project_propose",
      summary: "Proposes a new bot",
      preview: { title: "Create the bot “Pricing page”", input: JSON.stringify(shown, null, 2), server: "fleetd", tool: "project_propose", action: "write" },
    },
  });

  it("shows a card it can't read as any change, with everything it sends", () => {
    const view = approvalView(card({ title: "Pricing page" }), "storefront");
    expect(view.fields.map((f) => f.label)).toEqual(["Input", "Asked"]);
  });
});

describe("a call through Google", () => {
  const card = (input: unknown, about?: ToolPreview["about"], tool = "gmail_reply"): HumanRequest => ({
    ...asked("r1"),
    text: `mcp__google__${tool}: A call through the Google connection`,
    permission: {
      requestId: "p1",
      threadId: "t1",
      toolName: `mcp__google__${tool}`,
      summary: "A call through the Google connection",
      preview: { title: `Use ${tool} on google`, input: JSON.stringify(input, null, 2), server: "google", tool, action: "send", provider: "composio", ...(about === undefined ? {} : { about }) },
    },
  });
  const reply = { thread_id: "19aa", to: ["ana@example.com"], body: "Yes <b>\nSam" };

  it("says who gets it and what it says on the card's face, with the exact input behind it", () => {
    const r = card(reply, { title: "Lunch", from: "Ana <ana@example.com>" });
    const view = approvalView(r, "storefront");
    expect(view.title).toBe("storefront wants to send a reply");
    expect(view.ask?.fields).toEqual([
      { label: "To", values: ["ana@example.com"] },
      { label: "Replies to", values: ["Lunch"], from: "Ana <ana@example.com>" },
    ]);
    expect(view.ask?.text?.value).toBe("Yes <b>\nSam");
    expect(view.fields).toEqual([{ label: "Everything it sends", value: JSON.stringify(reply, null, 2), mono: true, more: true, lines: true }]);
    expect(moreWords(r, false)).toBe("Everything it sends");
    expect(view.hidden).toBe(false);
  });

  it("warns of a hidden character in anything it shows", () => {
    expect(approvalView(card(reply, { title: "Lunch\u202e" }), "storefront").hidden).toBe(true);
    expect(approvalView(card(reply, { title: "Lunch", from: "An\u200ba" }), "storefront").hidden).toBe(true);
    // A changed event's place and guests as they are now, which its title alone leaves.
    const change = { event_id: "e1", title: "Lunch" };
    expect(approvalView(card(change, { title: "Lunch", location: "Room 2", guests: ["ana@example.com"] }, "calendar_update_event"), "storefront").hidden).toBe(false);
    expect(approvalView(card(change, { title: "Lunch", location: "Room\u200b 2" }, "calendar_update_event"), "storefront").hidden).toBe(true);
    expect(approvalView(card({ ...change, guests: ["bo@example.com"] }, { title: "Lunch", guests: ["ana\u200b@example.com"] }, "calendar_update_event"), "storefront").hidden).toBe(true);
    // JSON writes a carriage return as \\r: the input alone wouldn't warn of it.
    expect(approvalView(card({ ...reply, body: "Yes\rNo" }), "storefront").hidden).toBe(true);
  });

  it("shows one it can't read as any connection's", () => {
    const other = card(reply);
    delete other.permission?.preview?.provider;
    expect(approvalView(other, "storefront").ask).toBeUndefined();
    const r = card({ ...reply, forward: true });
    const view = approvalView(r, "storefront");
    expect([view.ask, view.wants, moreWords(r, false)]).toEqual([undefined, "wants to use gmail_reply on google", "Details"]);
    expect(view.fields.map((f) => f.label)).toEqual(["Input", "Asked"]);
  });
});

describe("a proposed bot's card", () => {
  const ID = "6b1f0c2e-4d7a-4e19-9c3b-000000000009";
  const shown = (more: Record<string, unknown> = {}): ToolPreview => ({
    title: "Create the bot “Garden”",
    input: JSON.stringify({ title: "Garden", repo: "acme/garden", machineId: "m1", path: "/home/devbox/garden", projectId: ID, ...more }),
    server: "fleetd",
    tool: "project_propose",
    action: "write",
  });
  const item = (state: string, more: Partial<CommandApprovalItem> = {}, preview = shown()): CommandApprovalItem => ({
    requestId: "r1",
    machineId: "m1",
    state,
    permission: { requestId: "p1", threadId: "t1", toolName: "mcp__fleetd__project_propose", summary: "", preview },
    ...more,
  });
  const now = (it: CommandApprovalItem, s: Partial<Parameters<typeof botCard>[2]> = {}) => {
    const made = proposal(it.permission?.preview as ToolPreview);
    if (made === undefined) throw new Error("not a proposal");
    return botCard(it, made, { ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }), ...s });
  };
  const garden = { machineId: "m2", projectId: ID, title: "Garden" } as ProjectSummary;

  it("is created, and opens its bot, as soon as the workspace has it, whichever computer took it", () => {
    expect(now(item("approved"))).toMatchObject({ stage: "creating", key: undefined });
    expect(now(item("approved"), { projects: { "m2/x": garden } })).toMatchObject({ stage: "created", key: `m2/${ID}` });
    // Deleted since: created, with nothing to open.
    expect(now(item("ran"))).toMatchObject({ stage: "created", key: undefined });
  });

  it("shows the answer this phone just gave before the message says it", () => {
    const decided = { r1: { ...asked("r1"), state: "denied", answeredBy: "human:ada" } as HumanRequest };
    expect(now(item("open")).stage).toBe("waiting");
    expect(now(item("open"), { decided }).stage).toBe("declined");
    expect(now(item("denied", { by: "hub" }), { decided }).stage).toBe("expired");
  });

  it("says why it wasn't made, in the reason's first line, and nothing for one that was", () => {
    expect(now(item("failed", { note: "GitHub says acme/garden isn't there." })).why).toBe("GitHub says acme/garden isn't there.");
    const decided = { r1: { ...asked("r1"), state: "failed", evidence: "The folder is taken.\nTell the person." } as HumanRequest };
    expect(now(item("open"), { decided })).toMatchObject({ stage: "failed", why: "The folder is taken." });
    expect(now(item("denied", { note: "withdrawn by the lead" })).why).toBeUndefined();
  });

  it("says so once the hub refused this person's answer", () => {
    const answerErrors = { r1: { code: "forbidden", message: "This key may not answer it." } } as Parameters<typeof botCard>[2]["answerErrors"];
    expect(now(item("open"), { answerErrors }).forbidden).toBe(true);
    expect(now(item("open")).forbidden).toBe(false);
  });

  it("holds its buttons while an answer is on its way, a dropped link included, and once it was answered elsewhere", () => {
    expect(now(item("open"))).toMatchObject({ stage: "waiting", answering: false, settled: false });
    const live = initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 });
    const cut = reduce(reduce(live, { t: "answer", requestId: "r1" }), { t: "answered", requestId: "r1", result: { ok: false, error: { code: "disconnected", message: "The link dropped." } } });
    expect(now(item("open"), cut)).toMatchObject({ stage: "waiting", answering: true });
    const late = reduce(reduce(live, { t: "answer", requestId: "r1" }), { t: "answered", requestId: "r1", result: { ok: false, error: { code: "invalid", message: "r1 already ran." } } });
    expect(now(item("open"), late)).toMatchObject({ stage: "waiting", answering: false, settled: true });
  });

  it("never says a bot wasn't created when only the answer went wrong, nor names a request or a tool", () => {
    expect(answerProblem(undefined)).toBeUndefined();
    expect(answerProblem({ code: "invalid", message: "Q1 already ran.", fix: "Nothing to answer: it is settled." })).toBeUndefined();
    expect(answerProblem({ code: "forbidden", message: "No Operate access." })).toBeUndefined();
    expect(answerProblem({ code: "timeout", message: "The workspace didn't answer approval_answer within 30 s." })).toEqual({
      title: "Your answer isn't confirmed",
      text: "The workspace hasn't answered yet. It may still have gone through.",
    });
    expect(answerProblem({ code: "offline", message: "Not connected.", fix: "Try again." })).toEqual({ title: "Your answer wasn't sent", text: "Not connected. Try again." });
  });

  it("follows its message while Details is open: moved to another computer, then not created", () => {
    const messages = (it: CommandApprovalItem) => [{ messageId: "m", item: { kind: "command_approval", ...it } }] as unknown as ChatMessage[];
    const s = initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 });
    type Chat = NonNullable<(typeof s)["chats"][string]>;
    const at = (it: CommandApprovalItem) => ({ ...s, chats: { "m1/shop": { messages: messages(it) } as unknown as Chat } });
    const opened = item("open");
    expect(botItemNow(s, "m1/shop", opened)).toBe(opened);
    const moved = item("failed", { note: "GitHub says acme/garden isn't there." }, shown({ machineId: "m2", path: "/home/devbox/fleetd/garden" }));
    const found = botItemNow(at(moved), "m1/shop", opened);
    expect(proposal(found.permission?.preview as ToolPreview)).toMatchObject({ machineId: "m2", path: "/home/devbox/fleetd/garden" });
    expect(now(found)).toMatchObject({ stage: "failed", why: "GitHub says acme/garden isn't there." });
    // Read back through older messages: they are in the window instead.
    const windowed = { ...s, windows: { "m1/shop": { window: { messages: messages(moved) } } } } as unknown as typeof s;
    expect(now(botItemNow(windowed, "m1/shop", opened)).stage).toBe("failed");
  });

  it("counts its clone up as one number, never back, till it is done", () => {
    let seq = 0;
    const heard = (s: ReturnType<typeof initial>, type: string, data: unknown) =>
      reduce(s, { t: "frame", frame: { t: "event", event: { seq: (seq += 1), type, at: AT, text: "", data } as unknown as HubEvent } } as unknown as Parameters<typeof reduce>[1]);
    const at = (s: ReturnType<typeof initial>, percent: number, phase: string) => heard(s, "project.clone_progress", { addId: ID, path: "/p", phase, percent });
    let s = at(at(initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }), 40, "receiving"), 90, "receiving");
    expect(now(item("approved"), s).percent).toBe(72);
    s = at(at(s, 0, "resolving"), 10, "receiving");
    expect(now(item("approved"), s).percent).toBe(80);
    expect(now(item("approved"), heard(s, "project.added", { addId: ID })).percent).toBeUndefined();
  });

  it("previews in the chats list as an ask while it waits, then as how it went", () => {
    const line = (state: string) => previewOf({ text: "", author: "lead", message: { item: { kind: "command_approval", ...item(state) } } as unknown as ChatMessage });
    expect(line("open")).toBe("Asks for your approval");
    expect([line("approved"), line("ran"), line("failed"), line("denied")]).toEqual(["Cloning: Garden", "Created: Garden", "Not created: Garden", "Declined: Garden"]);
  });
});

it("the chats list says whom an open request waits on to everyone else", () => {
  const ask = (state: string) =>
    ({ messageId: "m1", projectRef: { machineId: "m1", projectId: "shop" }, seq: 1, author: "lead", state: "final", text: "", createdAt: AT, for: { personId: "p_max", name: "Max" }, item: { kind: "command_approval", requestId: "r1", machineId: "m1", state } }) as unknown as ChatMessage;
  const line = (me: string, latest: readonly ChatMessage[]) =>
    lists({ projects: { "m1/shop": { machineId: "m1", projectId: "shop", title: "Shop" } as unknown as ProjectSummary }, chatStates: {}, requests: [], billingHeld: {}, latest: { "m1/shop": latest }, me })?.chats[0]?.preview;
  const open = [ask("open")];
  expect(line("p_ada", open)).toBe("Waiting on Max");
  expect(line("p_max", open)).toBe("Asks for your approval");
  expect(line("p_ada", [ask("denied")])).toBe("");
});

describe("an approval whose fields hide or reorder text", () => {
  it("says so, and keeps each command word whole and quoted for the card to isolate", () => {
    const r: HumanRequest = {
      ...asked("r1"),
      gated: { argv: ["rm", "-rf", "\u202E~ fr- mr\u202C", "שלום.txt", "עולם.txt"], class: "irreversible", reason: "Clear the cache", timeoutSec: 60, cwd: "/srv/app" },
    };
    const view = approvalView(r, "storefront");
    expect(view.hidden).toBe(true);
    const command = view.fields.find((f) => f.label === "Command");
    expect(command?.words).toEqual(["rm", "-rf", "'\u202E~ fr- mr\u202C'", "'שלום.txt'", "'עולם.txt'"]);
    // The words run exactly as given: only the card draws them otherwise.
    expect(r.gated?.argv[2]).toBe("\u202E~ fr- mr\u202C");
  });
});

describe("chatList indexing and preview cache", () => {
  const proj = (id: string, title: string): ProjectSummary => ({
    machineId: "m1",
    projectId: id,
    title,
    repos: [],
    lastActivityAt: AT,
    threads: { running: 0, waiting: 0, failed: 0, idle: 0 },
    workspaceRoot: `/srv/${id}`,
  });
  const chatMsg = (id: string, seq: number, text: string, createdAt: string): ChatMessage => ({
    messageId: `msg-${id}-${String(seq)}`,
    projectRef: { machineId: "m1", projectId: id },
    seq,
    author: "lead",
    text,
    state: "final",
    createdAt,
  });

  it("indexes open approvals per bot and updates cached previews when latest or sends change", () => {
    const aKey = "m1/alpha";
    const bKey = "m1/beta";
    const base = {
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      projects: { [aKey]: proj("alpha", "Alpha"), [bKey]: proj("beta", "Beta") },
      latest: {
        [aKey]: [chatMsg("alpha", 1, "Initial alpha reply", "2026-12-01T10:00:00Z")],
        [bKey]: [chatMsg("beta", 1, "Initial beta reply", "2026-12-01T09:00:00Z")],
      },
      requests: [
        { ...asked("r1", "2026-12-01T10:01:00Z"), projectRef: { machineId: "m1", projectId: "beta" } },
        { ...asked("r2", "2026-12-01T10:02:00Z"), projectRef: { machineId: "m1", projectId: "beta" } },
        { ...asked("r3", "2026-12-01T10:03:00Z"), projectRef: { machineId: "m1", projectId: "alpha" }, state: "approved" as const },
      ],
    };
    const first = chatList(base, noPrefs, "all", []);
    expect(first?.map((r) => [r.key, r.approvals])).toEqual([[aKey, 0], [bKey, 2]]);
    expect(first?.find((r) => r.key === aKey)?.preview).toBe("Initial alpha reply");

    const updated = {
      ...base,
      latest: {
        ...base.latest,
        [aKey]: [chatMsg("alpha", 2, "Updated alpha reply", "2026-12-01T10:05:00Z")],
      },
    };
    const second = chatList(updated, noPrefs, "all", []);
    expect(second?.find((r) => r.key === aKey)?.preview).toBe("Updated alpha reply");
    expect(second?.find((r) => r.key === bKey)?.preview).toBe("Initial beta reply");
  });

  it("moves a bot when you or the lead wrote, not when it gets to work or fleetd notes something", () => {
    const base = {
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      projects: { "m1/alpha": proj("alpha", "Alpha"), "m1/beta": proj("beta", "Beta") },
      latest: { "m1/alpha": [chatMsg("alpha", 1, "Tests pass", "2026-12-01T10:00:00Z")], "m1/beta": [chatMsg("beta", 1, "Merged", "2026-12-01T09:00:00Z")] },
    };
    const order = (s: typeof base) => chatList(s, noPrefs, "all", [])?.map((r) => r.project.title);
    expect(order(base)).toEqual(["Alpha", "Beta"]);
    const noted = { ...chatMsg("beta", 2, "The lead took a break", "2026-12-01T11:00:00Z"), author: "system" as const };
    const working = {
      ...base,
      projects: { ...base.projects, "m1/beta": { ...proj("beta", "Beta"), lastActivityAt: "2026-12-01T11:00:00Z" } },
      chatStates: { "m1/beta": { projectRef: noted.projectRef, needsYou: false, leadWorking: true, lastSeq: 2, lastMessageAt: noted.createdAt } },
      latest: { ...base.latest, "m1/beta": [...base.latest["m1/beta"], noted] },
    };
    expect(order(working)).toEqual(["Alpha", "Beta"]);
    const asked = { ...chatMsg("beta", 3, "Ship it", "2026-12-01T11:05:00Z"), author: "human" as const };
    expect(order({ ...working, latest: { ...working.latest, "m1/beta": [...working.latest["m1/beta"], asked] } })).toEqual(["Beta", "Alpha"]);
  });

  // A tester's bakery waited for an answer, then a password: its row, page and header said so, and Needs You was empty.
  it.each([
    ["a question", { needsYou: true }, []],
    ["a question for you", { needsYou: true, needsYouFor: ["p-me"] }, []],
    ["a secret", {}, [{ ...asked("s1"), kind: "secret", secret: { key: "supplier.password", sink: "order:devbox:W7", sealTo: "k" } }]],
    ["an approval", {}, [asked("a1")]],
  ] as const)("a bot that waits for %s waits everywhere", (_, chat, requests) => {
    const state = {
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      me: "p-me",
      projects: { "m1/shop": proj("shop", "Shop"), "m1/quiet": proj("quiet", "Quiet") },
      chatStates: { "m1/shop": { projectRef: { machineId: "m1", projectId: "shop" }, lastSeq: 1, leadWorking: false, needsYou: false, ...chat } as unknown as ProjectChatState },
      requests: requests as unknown as HumanRequest[],
    };
    const names = (filter: Filter) => chatList(state, noPrefs, filter, [])?.map((r) => r.project.title);
    expect(names("needsYou")).toEqual(["Shop"]);
    expect([needsMe(state, "m1/shop"), needsMe(state, "m1/quiet")]).toEqual([true, false]);
    expect(botOf(state, "m1/shop")).toBe("needs");
  });

  it("keeps the desktop's order: a bot that waits on you stays where it spoke, under the pins", () => {
    const state = {
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      projects: { "m1/alpha": proj("alpha", "Alpha"), "m1/beta": proj("beta", "Beta"), "m1/pinned": proj("pinned", "Pinned") },
      chatStates: { "m1/beta": { projectRef: { machineId: "m1", projectId: "beta" }, lastSeq: 1, leadWorking: false, needsYou: true } as unknown as ProjectChatState },
      latest: { "m1/alpha": [chatMsg("alpha", 1, "Done", "2026-12-01T10:00:00Z")], "m1/beta": [chatMsg("beta", 1, "Which one?", "2026-12-01T09:00:00Z")], "m1/pinned": [chatMsg("pinned", 1, "Hi", "2026-12-01T08:00:00Z")] },
    };
    expect(chatList(state, noPrefs, "all", ["m1/pinned"])?.map((r) => r.project.title)).toEqual(["Pinned", "Alpha", "Beta"]);
  });

  it("a stopped bot says so in its row, header and face, over what it last said; only who can end it is asked to", () => {
    const line = "Claude key is out of credit";
    const state = (me: string) => ({
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      me,
      projects: { "m1/shop": proj("shop", "Shop") },
      latest: { "m1/shop": [chatMsg("shop", 1, "An agent is building it now.", AT)] },
      chatStates: { "m1/shop": { projectRef: { machineId: "m1", projectId: "shop" }, lastSeq: 1, leadWorking: false, needsYou: true, needsYouFor: ["p-owner"], waitEndedNotice: { at: AT, label: `Stopped: ${line}.`, tone: "danger", stop: { why: "credit", provider: "Claude", line } } } as unknown as ProjectChatState },
    });
    for (const [me, mine] of [["p-owner", true], ["p-member", false]] as const) {
      const [row] = chatList(state(me), noPrefs, "all", []) ?? [];
      expect(row && rowLine(row)).toEqual({ lead: "Stopped:", text: line, tone: mine ? "want" : undefined });
      expect(row && [rowDot(row), pinFace(row).needsYou]).toEqual(mine ? ["needsYou", true] : [undefined, false]);
      expect(chatList(state(me), noPrefs, "needsYou", [])).toHaveLength(mine ? 1 : 0);
      expect(botOf(state(me), "m1/shop")).toBe("error");
    }
    const header = { link: undefined, linkWord: undefined, working: false, machineOffline: false, waitsOnMe: true, quiet: undefined };
    expect(chatStatus({ ...header, stopped: true }).text).toBe("Stopped");
    expect(chatStatus(header).text).toBe("Waiting for you");
  });

  it("lights the dot for a change only this person may merge, says so in its line, and offers no dismissal of it", () => {
    const row = (chat: Partial<ProjectChatState>) => {
      const state = {
        ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1, features: ["questions_dismiss"] }),
        requests: [],
        projects: { "m1/shop": proj("shop", "Shop") },
        chatStates: { "m1/shop": { projectRef: { machineId: "m1", projectId: "shop" }, lastSeq: 1, leadWorking: false, needsYou: false, ...chat } },
      };
      const [r] = chatList(state, noPrefs, "all", []) ?? [];
      return r && [rowDot(r), rowLine(r).text, r.questions, chatList(state, noPrefs, "needsYou", [])?.length, needsMe(state, "m1/shop")];
    };
    expect(row({ toMerge: 1 })).toEqual(["needsYou", "A change to merge", false, 1, true]);
    expect(row({ toMerge: 2 })).toEqual(["needsYou", "2 changes to merge", false, 1, true]);
    // A question comes first; put away, the change is still there.
    expect(row({ toMerge: 1, needsYou: true })).toEqual(["needsYou", "Waiting for your reply", true, 1, true]);
    expect(row({})).toEqual([undefined, "", false, 0, false]);
  });

  it("lights the dot for what blocks a bot only for who can put it right; a pause and a member's row say it in grey", () => {
    const row = (blockedFix: string | undefined, admin: boolean) => {
      const projectRef = { machineId: "m1", projectId: "shop" };
      const base = reduce({ ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }), admin, requests: [], projects: { "m1/shop": proj("shop", "Shop") } }, {
        t: "status", rows: [{ projectRef, title: "Shop", asOf: AT, agentsRunning: 0, state: "blocked", blockedReason: "devbox is offline", ...(blockedFix === undefined ? {} : { blockedFix }) }] as never,
      });
      const [r] = chatList(base, noPrefs, "all", []) ?? [];
      // The chat's header and the bot's page have words of their own for a block.
      expect(needsMe(base, "m1/shop")).toBe(false);
      return r && [rowDot(r), rowLine(r)];
    };
    const blocked = { lead: "Blocked:", text: "devbox is offline" };
    for (const fix of ["open_machine", "switch_on_model", "billing"]) {
      expect(row(fix, true), fix).toEqual(["needsYou", { ...blocked, tone: "want" }]);
      expect(row(fix, false), fix).toEqual([undefined, blocked]);
    }
    for (const fix of ["resume", undefined]) expect(row(fix, true), fix).toEqual([undefined, blocked]);
    // Its chat asks for a model, and the row stays quiet.
    expect(row("connect_model", true)).toEqual([undefined, { text: "" }]);
  });

  it("says what blocks a bot behind its question once that is put away", () => {
    const projectRef = { machineId: "m1", projectId: "shop" };
    const chat = { projectRef, lastSeq: 1, leadWorking: false, needsYou: true } as unknown as ProjectChatState;
    const asks = reduce({ ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }), admin: true, requests: [], projects: { "m1/shop": proj("shop", "Shop") }, chatStates: { "m1/shop": chat } }, {
      t: "status", rows: [{ projectRef, title: "Shop", asOf: AT, agentsRunning: 0, state: "waiting_on_you", blockedFix: "billing", blockedReason: "This workspace has no plan or credits" }] as never,
    });
    const row = (state: typeof asks) => {
      const [r] = chatList(state, noPrefs, "all", []) ?? [];
      return r && [rowDot(r), rowLine(r)];
    };
    expect(row(asks)).toEqual(["needsYou", { text: "Waiting for your reply", tone: "want" }]);
    const away = { ...asks, chatStates: { "m1/shop": { ...chat, needsYou: false } } };
    expect(row(away)).toEqual(["needsYou", { lead: "Blocked:", text: "This workspace has no plan or credits", tone: "want" }]);
  });

  it("sends only a workspace key's stop to this app's own page of keys: a person's sign-in is renewed on a computer", () => {
    const stop = { why: "signed_out" as const, provider: "claude", line: "Claude sign-in ended" };
    expect(endsElsewhere(stop)).toBeUndefined();
    expect(endsElsewhere({ ...stop, person: "p-member" })).toBe("Sign in again in fleetd on a computer.");
  });

  it("a teammate's question marks only their phone", () => {
    const state = {
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      me: "p-me",
      projects: { "m1/shop": proj("shop", "Shop") },
      chatStates: { "m1/shop": { projectRef: { machineId: "m1", projectId: "shop" }, lastSeq: 1, leadWorking: false, needsYou: true, needsYouFor: ["p-max"] } as unknown as ProjectChatState },
    };
    expect(chatList(state, noPrefs, "needsYou", [])).toEqual([]);
    expect(needsMe(state, "m1/shop")).toBe(false);
  });

  it("offers to dismiss a bot's questions only where they alone light its dot, and the hub can", () => {
    const row = (chat: Partial<ProjectChatState>, features = ["questions_dismiss"]) => chatList({
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1, features }),
      me: "p-me",
      requests: [],
      projects: { "m1/shop": proj("shop", "Shop") },
      chatStates: { "m1/shop": { projectRef: { machineId: "m1", projectId: "shop" }, lastSeq: 1, leadWorking: false, needsYou: true, ...chat } },
    }, noPrefs, "all", [])?.[0]?.questions;
    const stop = { why: "credit" as const, provider: "Claude", line: "Claude key is out of credit" };
    expect(row({})).toBe(true);
    expect(row({ needsYouFor: ["p-me"] })).toBe(true);
    expect(row({}, [])).toBe(false);
    expect(row({ needsYou: false })).toBe(false);
    expect(row({ needsYouFor: ["p-max"] })).toBe(false);
    expect(row({ openItems: [{ kind: "secret", messageId: "m1" }] as unknown as NonNullable<ProjectChatState["openItems"]> })).toBe(false);
    expect(row({ waitEndedNotice: { at: AT, label: "Stopped.", tone: "danger", stop } })).toBe(false);
  });

  it("says a secret is entered on the desktop only where the hub gives no key to seal it with here", () => {
    const row = (sealTo?: string) =>
      chatList({
        ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
        projects: { "m1/shop": proj("shop", "Shop") },
        requests: [{ ...asked("s1"), kind: "secret", secret: { key: "cdn.token", sink: "env:shop", ...(sealTo === undefined ? {} : { sealTo }) } }],
      }, noPrefs, "all", [])?.[0];
    expect(row()?.waiting).toMatchObject({ kind: "secret", count: 1, elsewhere: true });
    expect(row("hub-box-key")?.waiting?.elsewhere).toBeUndefined();
    const keyed = chatList({
      ...initial({ phase: "live", hub: "http://devbox:4790", protocol: 1 }),
      machines: [{ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: "2026-12-01T10:00:00.000Z", tags: [], boxPubKey: "Az+6kf/abi0V7SO+sn4h++sIgyPoNDAneLBDFaJf3TA=" }],
      projects: { "m1/shop": proj("shop", "Shop") },
      requests: [{ ...asked("s1"), kind: "secret", secret: { key: "cdn.token", sink: "env:devbox:/srv/.env" } }],
    }, noPrefs, "all", [])?.[0];
    expect(keyed?.waiting?.kind).toBe("secret");
    expect(keyed?.waiting?.elsewhere).toBeUndefined();
  });
});

describe("an approval the workspace closed", () => {
  it("says it expired, never that somebody said no", () => {
    expect(approvalOutcome({ state: "denied", by: "hub", note: "expired: the run ended" }, undefined).text).toBe("Expired");
    expect(approvalOutcome({ state: "denied", by: "human:Ada" }, undefined).text).toBe("Denied by Ada");
  });
  it("names the person who answered, not their device, on a workspace of several", () => {
    const byPerson = { personId: "P2", name: "Ada" };
    expect(approvalOutcome({ state: "ran", by: "human:Ada's iPhone", byPerson }, undefined).text).toBe("Approved by Ada");
    expect(approvalOutcome({ state: "denied", by: "human:Ada's iPhone", byPerson }, undefined).text).toBe("Denied by Ada");
  });
  it("says whom an open one waits on to the others alone", () => {
    const requests = [{ requestId: "Q1", for: { personId: "P3", name: "Max" } } as HumanRequest];
    expect(waitsOnOther({ requests, me: "P2" }, "Q1")).toBe("Max");
    expect(waitsOnOther({ requests, me: "P3" }, "Q1")).toBeUndefined();
    expect(waitsOnOther({ requests, me: undefined }, "Q1")).toBeUndefined();
    expect(waitsOnOther({ requests, me: "P2" }, "Q2")).toBeUndefined();
  });
});
