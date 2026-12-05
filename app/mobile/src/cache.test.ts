import { describe, expect, it } from "vitest";
import { cachedOf, openChatOf, parseCached, WARM_KEPT, withCached, type Cached } from "./cache";
import { emptyChat, UPLOAD_CUT, type ChatMessage, type ChatSend, type HumanRequest } from "./desktop";
import { initial, LATEST, WARM } from "./store";

const HUB = "http://devbox:4790";
const REF = { machineId: "m1", projectId: "inbox" };
const hub = { phase: "connecting", hub: HUB, attempt: 0 } as const;
const row = (clientRequestId: string, state: ChatSend["state"]): ChatSend => ({ clientRequestId, text: "hi", attachments: [], at: "2026-10-28T10:00:00Z", state });

describe("the cache", () => {
  it("keeps a send that was on its way as one that may have reached the hub, and a failed one to try again", () => {
    const s = { ...initial(hub), sends: { "m1/inbox": [row("a", { t: "sending" }), row("b", { t: "failed", error: { code: "x", message: "No." } }), row("c", { t: "queued" })] } };
    expect(cachedOf(HUB, s).sends["m1/inbox"]?.map((r) => [r.clientRequestId, r.state.t, r.reached === true])).toEqual([
      ["a", "reconnecting", true],
      ["b", "failed", false],
      ["c", "queued", false],
    ]);
  });

  it("keeps a message still waiting for its files as not sent, with its words: the upload is gone with the app", () => {
    const s = { ...initial(hub), sends: { "m1/inbox": [{ ...row("a", { t: "sending" }), uploading: true as const }, row("b", { t: "queued" })], "m1/other": [{ ...row("c", { t: "sending" }), uploading: true as const }] } };
    const kept = cachedOf(HUB, s).sends;
    expect(kept["m1/inbox"]?.map((r) => [r.clientRequestId, r.text, r.state.t, r.uploading])).toEqual([
      ["a", "hi", "failed", undefined],
      ["b", "hi", "queued", undefined],
    ]);
    const cut = kept["m1/other"]?.[0]?.state;
    expect(cut?.t === "failed" ? [cut.error.code, cut.error.message] : cut).toEqual([UPLOAD_CUT, expect.stringMatching(/^the app closed before its files finished uploading\. Try again sends it with those that were up\.$/)]);
    // Read back as the app starts again, it is still there, not sent, never sent by itself.
    const back = parseCached(JSON.parse(JSON.stringify(cachedOf(HUB, s))), HUB);
    expect(back?.sends["m1/other"]?.map((r) => r.state.t)).toEqual(["failed"]);
  });

  it("shows no lead working until the hub says so again", () => {
    const kept = cachedOf(HUB, { ...initial(hub), projects: {}, chatStates: { "m1/inbox": { projectRef: REF, lastSeq: 3, leadWorking: true, needsYou: true } } });
    expect(withCached(initial(hub), kept).chatStates["m1/inbox"]).toMatchObject({ leadWorking: false, needsYou: true, lastSeq: 3 });
  });

  it("keeps the open approvals, so their chats open with their counts and in their place", () => {
    const open = { requestId: "Q1", projectRef: REF, kind: "approval", text: "Run it", state: "open", createdAt: "2026-10-28T10:00:00Z" } as unknown as HumanRequest;
    const kept = JSON.parse(JSON.stringify(cachedOf(HUB, { ...initial(hub), projects: {}, requests: [open] }))) as unknown;
    expect(withCached(initial(hub), parseCached(kept, HUB) as Cached).requests).toEqual([open]);
    expect(parseCached({ hub: HUB, chatStates: {}, latest: {}, sends: {} }, HUB)?.requests).toBeUndefined();
  });

  it("reads back only this hub's, of the right shape", () => {
    const kept = JSON.parse(JSON.stringify(cachedOf(HUB, { ...initial(hub), projects: {} }))) as unknown;
    expect(parseCached(kept, HUB)).toMatchObject({ hub: HUB, projects: {} });
    expect(parseCached(kept, "http://lab:4790")).toBeNull();
    expect(parseCached("nonsense", HUB)).toBeNull();
    expect(parseCached({ hub: HUB, chatStates: {}, latest: { k: "x" }, sends: {} }, HUB)?.latest).toEqual({});
  });

  it("keeps who the person is, their picture and role too, so the avatar shows at once on the next launch", () => {
    const s = { ...initial(hub), projects: {}, me: "p_1", meName: "Sam", meAvatar: "0123456789abcdef", meRole: "owner" as const };
    const kept = parseCached(JSON.parse(JSON.stringify(cachedOf(HUB, s))) as unknown, HUB);
    expect(kept).toMatchObject({ me: "p_1", meName: "Sam", meAvatar: "0123456789abcdef", meRole: "owner" });
    if (kept === null) throw new Error("not read back");
    expect(withCached(initial(hub), kept)).toMatchObject({ meAvatar: "0123456789abcdef", meRole: "owner" });
  });

  it("keeps the tools the hub leaves out, so a fleetd cloud team paired with a code opens as a team", () => {
    const leftOut = ["hub_update", "hub_restart"];
    const kept = parseCached(JSON.parse(JSON.stringify(cachedOf(HUB, { ...initial(hub), projects: {}, leftOut }))) as unknown, HUB);
    if (kept === null) throw new Error("not read back");
    expect(withCached(initial(hub), kept).leftOut).toEqual(leftOut);
    // A cache from before it kept them, or with odd ones: the hub's next answer says.
    const { leftOut: _gone, ...older } = kept;
    expect(withCached(initial(hub), older).leftOut).toEqual([]);
    expect(parseCached({ ...kept, leftOut: ["hub_restart", 3] }, HUB)?.leftOut).toEqual(["hub_restart"]);
  });

  it("keeps the open chat, from a screen before what showed to its newest, and where it was scrolled to", () => {
    const m = (seq: number): ChatMessage => ({ messageId: `m${String(seq)}`, projectRef: REF, seq, author: "lead", text: `line ${String(seq)}`, attachments: [], createdAt: "2026-10-28T10:00:00Z", state: "final" });
    const chat = { ...emptyChat, messages: Array.from({ length: 200 }, (_, i) => m(i + 1)), loaded: true };
    const at = { offset: 1840, rows: 24, oldestSeq: 150 };
    const s = { ...initial(hub), projects: { "m1/inbox": { machineId: "m1", projectId: "inbox", title: "Ada" } as never }, chats: { "m1/inbox": chat } };
    const kept = parseCached(JSON.parse(JSON.stringify(cachedOf(HUB, s, { key: "m1/inbox", at }))) as unknown, HUB) as Cached;
    expect(kept.open).toMatchObject({ key: "m1/inbox", offset: 1840, rows: 24, oldestSeq: 150, hasOlder: true });
    expect(kept.open?.messages.map((x) => x.seq)).toEqual(Array.from({ length: 81 }, (_, i) => i + 120));
    // Opened as it was, until its latest page starts it over.
    expect(withCached(initial(hub), kept).chats["m1/inbox"]).toMatchObject({ cached: true, loaded: false, hasOlder: true });
    // Scrolled further back than it keeps: it opens at its newest end.
    expect(openChatOf("m1/inbox", { ...chat, messages: Array.from({ length: 900 }, (_, i) => m(i + 1)) }, { offset: 90_000, rows: 700, oldestSeq: 10 })).toMatchObject({ offset: 0, rows: 0 });
    // None open, or one with nothing in it: none kept.
    expect(cachedOf(HUB, s).open).toBeUndefined();
    expect(openChatOf("m1/inbox", emptyChat, at)).toBeUndefined();
  });
});

describe("warm chats on disk", () => {
  const msg = (seq: number): ChatMessage => ({ messageId: `m${String(seq)}`, seq, author: "lead", text: String(seq), state: "final", createdAt: "2026-11-07T10:00:00.000Z" }) as unknown as ChatMessage;
  const run = (n: number) => Array.from({ length: n }, (_, i) => msg(i + 1));
  const project = (at: string) => ({ machineId: "m1", projectId: "p", title: "p", workspaceRoot: "/w", lastActivityAt: at, threads: { running: 0, waiting: 0, failed: 0, idle: 0 } });

  it("keeps a screenful of the chats that spoke last, and their screens, so each opens whole after a relaunch", () => {
    const keys = Array.from({ length: WARM_KEPT + 2 }, (_, i) => `m1/c${String(i)}`);
    const projects = Object.fromEntries(keys.map((k, i) => [k, project(`2026-11-07T${String(10 + i).padStart(2, "0")}:00:00Z`)]));
    const latest = Object.fromEntries(keys.map((k) => [k, run(WARM)]));
    const screens = { [keys.at(-1)!]: [], [keys[0]!]: [] };
    const kept = parseCached(JSON.parse(JSON.stringify(cachedOf(HUB, { ...initial(hub), projects, latest, screens } as never))), HUB)!;
    // The two that spoke first keep their newest few, the rest a screenful.
    expect(keys.map((k) => kept.latest[k]?.length)).toEqual([LATEST, LATEST, ...Array<number>(WARM_KEPT).fill(WARM)]);
    expect(Object.keys(kept.screens ?? {})).toEqual([keys.at(-1)]);
    expect(withCached(initial(hub), kept).screens[keys.at(-1)!]).toEqual([]);
  });
});
