import { describe, expect, it } from "vitest";
import type { ChatMessage, HubEvent } from "./desktop";
import { effectsOf, initial, keptLatest, LATEST, LOOK, reduce, WARM } from "./store";

const event = (type: string, extra: Partial<HubEvent> = {}): HubEvent => ({ seq: 1, at: "2026-11-07T10:00:00.000Z", type, summary: type, ...extra });

describe("what an event reads again", () => {
  it("a bot or machine coming or going reads the snapshot again, so its chats leave the list at once", () => {
    expect(effectsOf(event("project.removed")).snapshot).toBe(true);
    expect(effectsOf(event("project.added")).snapshot).toBe(true);
    // The hub erased the machine's projects with it: their chats go without a restart.
    expect(effectsOf(event("machine.removed", { machineId: "devbox" })).snapshot).toBe(true);
    expect(effectsOf(event("machine.offline", { machineId: "devbox" })).snapshot).toBe(false);
  });

  it("a machine going offline or back, or its usage paused or lifted, reads Status again: whether a bot is blocked", () => {
    expect(effectsOf(event("machine.offline", { machineId: "devbox" })).status).toBe(true);
    expect(effectsOf(event("machine.online", { machineId: "devbox" })).status).toBe(true);
    expect(effectsOf(event("usage.paused", { machineId: "devbox" })).status).toBe(true);
    expect(effectsOf(event("chat.message")).status).toBe(false);
    // A lead started, as one moved to fleetd's computers or back: whether its machine still holds it up.
    expect(effectsOf(event("lead.started")).status).toBe(true);
  });

  it("someone pinning or unpinning a message reads that chat's pins again, never the person's pinned chats", () => {
    const projectRef = { machineId: "devbox", projectId: "p1" };
    const pinned = effectsOf(event("chat.message_pins", { data: { projectRef, messageId: "m1", pinned: true, by: { personId: "a", name: "Ada" } } }));
    expect(pinned.messagePins).toBe("devbox/p1");
    expect(pinned.pins).toBe(false);
    expect(effectsOf(event("chat.pins")).messagePins).toBeUndefined();
  });

  it("a change to the hub's people (a new picture) reads who the person is again", () => {
    expect(effectsOf(event("people.changed")).info).toBe(true);
    expect(effectsOf(event("project.settings")).info).toBe(false);
  });

  it("an agent starting, ending or moving reads the orders board again, which counts each bot's agents at work", () => {
    expect(effectsOf(event("task.started")).board).toBe(true);
    expect(effectsOf(event("workstream.closed")).board).toBe(true);
    expect(effectsOf(event("chat.message")).board).toBe(false);
    const p1 = { machineId: "devbox", projectId: "p1" };
    const lane = (laneId: string, role: string, status: string) => ({ laneId, role, status, title: laneId });
    const orders = [
      { projectRef: p1, lanes: [lane("lead", "lead", "working"), lane("a", "writer", "working"), lane("b", "reviewer", "starting"), lane("c", "writer", "done")] },
      // The same agent on a second order counts once.
      { projectRef: p1, lanes: [lane("a", "writer", "working")] },
      { projectRef: { machineId: "devbox", projectId: "p2" }, lanes: [lane("d", "writer", "failed")] },
    ] as never;
    const s = reduce(initial({ phase: "live", hub: "http://devbox:4790" } as never), { t: "board", orders });
    expect(s.running).toEqual({ "devbox/p1": 2 });    // Read again as it was (an order's events come in bursts): the state is the same one, and nothing draws again.
    expect(reduce(s, { t: "board", orders: JSON.parse(JSON.stringify(orders)) as never })).toBe(s);
  });

  it("opens a chat on the newest messages the list holds, shown until its latest page starts it over", () => {
    const m = (seq: number): ChatMessage => ({ messageId: `m${String(seq)}`, projectRef: { machineId: "m1", projectId: "p" }, seq, author: "lead", text: "hi", attachments: [], createdAt: "2026-11-07T10:00:00.000Z", state: "final" });
    const s = { ...initial({ phase: "live", hub: "http://devbox:4790" } as never), latest: { "m1/p": [m(8), m(9)] } };
    expect(reduce(s, { t: "chat_open", key: "m1/p" }).chats["m1/p"]).toMatchObject({ messages: [m(8), m(9)], cached: true, loaded: false });
    expect(reduce(s, { t: "chat_open", key: "m1/q" }).chats["m1/q"]).toMatchObject({ messages: [], loaded: false });
  });

  it("forgets an approval's \"Not connected\" once the workspace is read again, and keeps a refusal", () => {
    // Seen on the Duo: Approve pressed while the workspace restarted kept "Not connected to the workspace." under the
    // card after it was back, as if the person still couldn't answer.
    const s = initial({ phase: "live", hub: "http://devbox:4790" } as never);
    const offline = { code: "offline", message: "Not connected to the workspace." };
    const refused = { code: "forbidden", message: "Only the order's owner can answer this." };
    let out = reduce(s, { t: "answered", requestId: "r1", result: { ok: false, error: offline } } as never);
    out = reduce(out, { t: "answered", requestId: "r2", result: { ok: false, error: refused } } as never);
    expect(Object.keys(out.answerErrors)).toEqual(["r1", "r2"]);
    out = reduce(out, { t: "requests", requests: [] });
    expect(out.answerErrors).toEqual({ r2: refused });
  });
});

describe("the newest messages kept for a chat's row", () => {
  const msg = (seq: number, author = "lead") => ({ messageId: `m${String(seq)}`, seq, author, text: String(seq), state: "final", createdAt: "2026-11-07T10:00:00.000Z" }) as unknown as ChatMessage;
  const seqs = (ms: readonly ChatMessage[]) => ms.map((m) => m.seq);

  it("keeps the newest few, in order", () => {
    expect(LATEST).toBe(3);
    expect(seqs(keptLatest([msg(5), msg(1), msg(4), msg(3), msg(2)]))).toEqual([3, 4, 5]);
  });

  it("keeps back to the newest one with something to say when the newest are fleetd's own, up to LOOK, none left out", () => {
    const own = (seq: number) => msg(seq, "system");
    expect(seqs(keptLatest([msg(1), msg(2), own(3), own(4), own(5), own(6)]))).toEqual([2, 3, 4, 5, 6]);
    // The lead's moved-in history is what it said; an agent's moved-in note isn't.
    const moved = (seq: number, author: string) => ({ ...msg(seq, author), history: "lead_message" }) as unknown as ChatMessage;
    expect(seqs(keptLatest([msg(1), moved(2, "lead"), own(3), own(4), own(5)]))).toEqual([2, 3, 4, 5]);
    expect(seqs(keptLatest([msg(1), moved(2, "agent"), own(3), own(4), own(5)]))).toEqual([1, 2, 3, 4, 5]);
    // Nothing to say within LOOK: the newest few alone.
    const far = [msg(1), ...Array.from({ length: LOOK }, (_, i) => own(i + 2))];
    expect(seqs(keptLatest(far))).toEqual([LOOK - 1, LOOK, LOOK + 1]);
  });

  it("keeps a warm chat a screenful deep, with no gap between what was kept and a page read after it", () => {
    const key = "m1/inbox";
    const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
    const s0 = initial({ phase: "live", hub: "http://devbox:4790" } as never);
    const warm = reduce(s0, { t: "latest", key, messages: run(1, WARM) });
    expect(seqs(warm.latest[key]!)).toEqual(seqs(run(1, WARM)));
    // A page reaching back into it: one run, still a screenful.
    const on = reduce(warm, { t: "latest", key, messages: run(WARM - 1, WARM + 3) });
    expect(seqs(on.latest[key]!)).toEqual(seqs(run(4, WARM + 3)));
    // One that doesn't (messages came while away): it alone, as a chat opens on a run with none left out.
    const away = reduce(warm, { t: "latest", key, messages: run(40, 42) });
    expect(seqs(away.latest[key]!)).toEqual([40, 41, 42]);
  });
});
