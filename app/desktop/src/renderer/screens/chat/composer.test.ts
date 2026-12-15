// The chat composer's rules: Enter sends and Shift+Enter doesn't, a terse reply is a message like any other, the
// receipts stay quiet unless something needs you, ↑ brings back your last message, and a project's draft and files
// outlive the view (its words outlive the app).
import { describe, expect, it, vi } from "vitest";
import type { DataLayer } from "../../src/data/queries";
import { UPLOAD_CUT } from "../../src/data/chat";
import { receiptFor, type Sendable, sendsOn } from "./composerModel";
import { createDrafts, emptyDraft, followDrafts, persistDrafts, readSaved } from "./drafts";

const key = (k: string, over: Partial<Parameters<typeof sendsOn>[0]> = {}) => ({ key: k, shiftKey: false, altKey: false, isComposing: false, ...over });

describe("the box", () => {
  it("sends on Enter, and Shift+Enter or an IME's Enter never sends", () => {
    expect(sendsOn(key("Enter"))).toBe(true);
    expect(sendsOn(key("Enter", { shiftKey: true }))).toBe(false);
    expect(sendsOn(key("Enter", { altKey: true }))).toBe(false);
    expect(sendsOn(key("Enter", { isComposing: true }))).toBe(false);
    expect(sendsOn(key("a"))).toBe(false);
  });
});

describe("receipts", () => {
  const m = (over: Partial<Sendable>): Sendable => ({ state: "sent", ...over });

  it("say a message the app closed on mid-upload wasn't sent, with Edit to put it back and attach the rest", () => {
    const cut = receiptFor(m({ state: "failed", error: { code: UPLOAD_CUT, message: "the app closed…" } }), false);
    expect(cut).toEqual({ kind: "bad", line: "not sent: the app closed before its files finished uploading", acts: ["edit", "dismiss"] });
  });
});

describe("a bot's draft", () => {
  const layer = (answer: () => Promise<unknown>) => ({ call: vi.fn(answer) as unknown as DataLayer["call"] });

  it("keeps its words per bot, and drops an emptied draft", () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: true, output: {} })));
    d.set("devbox/api", (x) => ({ ...x, text: "half a thought" }));
    d.set("devbox/web", (x) => ({ ...x, text: "other" }));
    expect(d.store.getState()["devbox/api"]?.text).toBe("half a thought");
    d.set("devbox/api", () => emptyDraft);
    expect(Object.keys(d.store.getState())).toEqual(["devbox/web"]);
  });

  it("takes back a message that didn't go with its files, after words already in the box", () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: true, output: {} })));
    d.set("devbox/api", (x) => ({ ...x, text: "and also" }));
    const ref = { attachmentId: "F1", name: "shot.png", mime: "image/png", bytes: 68 } as const;
    d.restore("devbox/api", "see this", [ref]);
    const draft = d.store.getState()["devbox/api"];
    expect(draft?.text).toBe("and also\n\nsee this");
    expect(draft?.attached.map((a) => [a.name, a.bytes, a.upload])).toEqual([["shot.png", 68, { ok: true, ref }]]);
  });

  it("gives a message sent mid-upload its files once they are up, in order, with the box left empty", async () => {
    let answer: (v: unknown) => void = () => undefined;
    const d = createDrafts(layer(() => new Promise((resolve) => (answer = resolve))));
    d.attach("devbox/api", [new File(["png"], "shot.png", { type: "image/png" })]);
    const ref = { attachmentId: "F1", name: "done.png", mime: "image/png", bytes: 1 } as const;
    d.restore("devbox/api", "", [ref]);
    const attached = d.store.getState()["devbox/api"]?.attached ?? [];
    expect(attached.map((a) => a.upload === undefined)).toEqual([true, false]);
    // Send: the box empties, the files go on uploading.
    d.set("devbox/api", () => emptyDraft);
    expect(d.busy()).toBe(true);
    const files = d.whenUploaded("devbox/api", "look", attached);
    await vi.waitFor(() => {
      answer({ ok: true, output: { attachmentId: "F2", bytes: 3, sha256: "x" } });
      expect(d.busy()).toBe(false);
    });
    expect(await files).toEqual([{ attachmentId: "F2", name: "shot.png", mime: "image/png", bytes: 3 }, ref]);
    expect(d.store.getState()["devbox/api"]).toBeUndefined();
  });

  it("puts a message back in the box when a file sent mid-upload fails, saying which, with Try again", async () => {
    let answer: (v: unknown) => void = () => undefined;
    const d = createDrafts(layer(() => new Promise((resolve) => (answer = resolve))));
    d.attach("devbox/api", [new File(["notes"], "notes.txt", { type: "text/plain" })]);
    const attached = d.store.getState()["devbox/api"]?.attached ?? [];
    d.set("devbox/api", () => emptyDraft);
    const files = d.whenUploaded("devbox/api", "read this", attached);
    await vi.waitFor(() => {
      answer({ ok: false, error: { code: "unavailable", message: "The workspace's file store didn't answer." } });
      expect(d.busy()).toBe(false);
    });
    expect(await files).toBeUndefined();
    const back = d.store.getState()["devbox/api"];
    expect(back?.text).toBe("read this");
    expect(back?.error).toBe("notes.txt didn’t upload: The workspace's file store didn't answer. Remove it to send.");
    expect(back?.attached.map((a) => [a.name, a.upload?.ok, a.file?.name])).toEqual([["notes.txt", false, "notes.txt"]]);
  });

  it("puts a message back, the file kept to try again, when its upload threw rather than answered", async () => {
    let fail: (e: Error) => void = () => undefined;
    const d = createDrafts(layer(() => new Promise((_, reject) => (fail = reject))));
    d.attach("devbox/api", [new File(["notes"], "notes.txt", { type: "text/plain" })]);
    const attached = d.store.getState()["devbox/api"]?.attached ?? [];
    d.set("devbox/api", () => emptyDraft);
    const files = d.whenUploaded("devbox/api", "read this", attached);
    await vi.waitFor(() => {
      fail(new Error("socket gone"));
      expect(d.busy()).toBe(false);
    });
    expect(await files).toBeUndefined();
    const back = d.store.getState()["devbox/api"];
    expect(back?.error).toBe("notes.txt didn’t upload: It stopped before the workspace had it. Remove it to send.");
    expect(back?.attached.map((a) => [a.name, a.upload?.ok, a.file?.name])).toEqual([["notes.txt", false, "notes.txt"]]);
  });
});

describe("a draft after quitting", () => {
  const layer = { call: vi.fn() as unknown as DataLayer["call"] };
  const memory = () => {
    const kept = new Map<string, string>();
    return {
      kept,
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: vi.fn((k: string, v: string) => void kept.set(k, v)),
      removeItem: (k: string) => void kept.delete(k),
    };
  };

  it("keeps each bot's words, once typing pauses, and brings them back on the next start", () => {
    vi.useFakeTimers();
    const storage = memory();
    const d = createDrafts(layer);
    persistDrafts(d, storage);
    d.set("devbox/api", (x) => ({ ...x, text: "half a" }));
    d.set("devbox/api", (x) => ({ ...x, text: "half a thought" }));
    expect(storage.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const next = createDrafts(layer, readSaved(storage));
    expect(next.store.getState()["devbox/api"]).toEqual({ text: "half a thought", attached: [] });
    vi.useRealTimers();
  });

  // The second quality sweep: a draft sent from a second tab stayed in the first, a press of Enter from going twice.
  it("follows another tab's words: a draft sent or changed there is gone or changed here; the rest stay", () => {
    const d = createDrafts(layer, { "devbox/api": "ship it", "devbox/web": "mine alone" });
    const target = new EventTarget();
    followDrafts(d, target);
    const storageEvent = (oldValue: object, newValue: object | null) =>
      Object.assign(new Event("storage"), { key: "fleetd.drafts.v1", oldValue: JSON.stringify(oldValue), newValue: newValue === null ? null : JSON.stringify(newValue) });
    // The other tab sent devbox/api (its words gone from storage) and typed in devbox/docs.
    target.dispatchEvent(storageEvent({ "devbox/api": "ship it", "devbox/web": "mine alone" }, { "devbox/web": "mine alone", "devbox/docs": "new there" }));
    expect(d.store.getState()["devbox/api"]).toBeUndefined();
    expect(d.store.getState()["devbox/docs"]).toEqual({ text: "new there", attached: [] });
    expect(d.store.getState()["devbox/web"]).toEqual({ text: "mine alone", attached: [] });
    // Everything cleared there: this tab's words for what it changed go too.
    target.dispatchEvent(storageEvent({ "devbox/web": "mine alone", "devbox/docs": "new there" }, null));
    expect(d.store.getState()).toEqual({});
  });

  it("writes the last keystrokes at once when the app quits or restarts", () => {
    vi.useFakeTimers();
    const storage = memory();
    const d = createDrafts(layer);
    const flush = persistDrafts(d, storage);
    d.set("devbox/api", (x) => ({ ...x, text: "typed just now" }));
    flush();
    expect(readSaved(storage)).toEqual({ "devbox/api": "typed just now" });
    d.set("devbox/api", () => emptyDraft);
    flush();
    vi.advanceTimersByTime(300);
    expect(readSaved(storage)).toEqual({});
    vi.useRealTimers();
  });

  it("reads nothing from a damaged store", () => {
    expect(readSaved({ getItem: () => "{not json" })).toEqual({});
    expect(readSaved({ getItem: () => JSON.stringify({ "devbox/api": 3, "devbox/web": "ok" }) })).toEqual({ "devbox/web": "ok" });
  });

  it("keeps picked spans through reload and edit, never inferring them from identical typed or pasted words", () => {
    const storage = memory();
    const drafts = createDrafts(layer);
    const flush = persistDrafts(drafts, storage);
    const bot = "devbox/api";
    const chip = { model: "astra", start: 0, end: 5 };
    drafts.restore(bot, "Astra", [], [], [chip]);
    drafts.type(bot, "Astra Astra", undefined, 6);
    flush();
    const restored = createDrafts(layer, readSaved(storage));
    expect(restored.get(bot).chips).toEqual([{ ...chip, start: 6, end: 11 }]);
    restored.restore(bot, "Astra", [], [], [chip]);
    expect(restored.get(bot).chips).toEqual([{ ...chip, start: 6, end: 11 }, { ...chip, start: 13, end: 18 }]);
    restored.type(bot, "Astra Asta\n\nAstra", undefined, 9);
    expect(restored.get(bot).chips).toEqual([{ ...chip, start: 12, end: 17 }]);
  });

  it("keeps plain-prose typing out of Zustand notifications while staying synchronous in get and allTexts", () => {
    const d = createDrafts(layer);
    const storeCalls = vi.fn();
    const textCalls = vi.fn();
    d.store.subscribe(storeCalls);
    d.onTextChange(textCalls);

    // Transition empty -> sendable notifies the store once without bumping externalRev.
    d.type("devbox/api", "h");
    expect(storeCalls).toHaveBeenCalledTimes(1);
    expect(d.externalRev("devbox/api")).toBe(0);

    // Subsequent plain-prose characters bypass Zustand completely while staying visible to get() and allTexts().
    d.type("devbox/api", "he");
    d.type("devbox/api", "hel");
    d.type("devbox/api", "hello world");
    expect(storeCalls).toHaveBeenCalledTimes(1);
    expect(textCalls).toHaveBeenCalledTimes(3);
    expect(d.get("devbox/api").text).toBe("hello world");
    expect(d.allTexts()).toEqual({ "devbox/api": "hello world" });

    // Mention/skill triggers and sendable transitions notify the store again.
    d.type("devbox/api", "hello @bot");
    expect(storeCalls).toHaveBeenCalledTimes(2);
    expect(d.get("devbox/api").text).toBe("hello @bot");

    // External set() bumps externalRev so the uncontrolled textarea syncs.
    d.set("devbox/api", () => emptyDraft);
    expect(d.externalRev("devbox/api")).toBe(1);
    expect(d.get("devbox/api").text).toBe("");
    expect(d.allTexts()).toEqual({});
  });
});
