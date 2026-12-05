// The chat composer's rules: Enter sends and Shift+Enter doesn't, a terse reply is a message like any other, the
// receipts stay quiet unless something needs you, ↑ brings back your last message, and a project's draft and files
// outlive the view (its words outlive the app).
import { describe, expect, it, vi } from "vitest";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_PART_BYTES } from "../../../shared/contracts";
import { MAX_CALL_INPUT_BYTES } from "../../../shared/ipc";
import { FIRST_PIECE_BYTES } from "../../../shared/transfer";
import type { DataLayer } from "../../src/data/queries";
import { pastedName } from "./attachments";
import { UPLOAD_CUT } from "../../src/data/chat";
import { checkMessage, placeholder, recallsOn, receiptFor, receiptMark, type Sendable, sendsOn, stopFailed } from "./composerModel";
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

  it("takes terse replies as they are, and a file on its own", () => {
    expect(checkMessage("  1 go, 2 rec ", 0)).toEqual({ ok: true, text: "1 go, 2 rec" });
    expect(checkMessage("nvm", 0)).toEqual({ ok: true, text: "nvm" });
    expect(checkMessage("", 1)).toEqual({ ok: false, reason: "Add a few words about the files." });
    expect(checkMessage("   ", 0)).toEqual({ ok: false, reason: "" });
    expect(checkMessage("x".repeat(100_000), 0).ok).toBe(true);
    const long = checkMessage("x".repeat(100_001), 0);
    expect(long.ok ? "" : long.reason).toMatch(/at most 100,000 characters; this is 100,001/);
  });

  it("says a message to a working lead lands at its next step", () => {
    expect(placeholder(true)).toMatch(/next step/);
    expect(placeholder(false)).toBe("Message the lead");
    expect(placeholder(undefined)).toBe("Message the lead");
  });

  it("brings back your last message on ↑, only into an empty box and never mid-text", () => {
    const up = (over: Partial<Parameters<typeof recallsOn>[0]> = {}) => ({ ...key("ArrowUp"), metaKey: false, ctrlKey: false, ...over });
    const empty = { text: "", attached: [] };
    expect(recallsOn(up(), empty)).toBe(true);
    expect(recallsOn(up(), { text: "half", attached: [] })).toBe(false);
    expect(recallsOn(up(), { text: "", attached: [{}] })).toBe(false);
    expect(recallsOn(up({ shiftKey: true }), empty)).toBe(false);
    expect(recallsOn(up({ metaKey: true }), empty)).toBe(false);
    expect(recallsOn(up({ isComposing: true }), empty)).toBe(false);
    expect(recallsOn({ ...up(), key: "ArrowDown" }, empty)).toBe(false);
  });

  it("names pasted images so two read apart", () => {
    expect(pastedName("image/png", 1)).toBe("pasted-1.png");
    expect(pastedName("image/jpeg", 2)).toBe("pasted-2.jpg");
    expect(pastedName("text/plain", 3)).toBe("pasted-3.txt");
  });
});

describe("a stop that didn't stop", () => {
  it("says why in one plain sentence, never the hub's words", () => {
    expect(stopFailed("forbidden")).toBe("This computer’s key can’t stop this bot’s work.");
    expect(stopFailed("offline")).toMatch(/^Not connected/);
    expect(stopFailed("disconnected")).toBe(stopFailed("offline"));
    expect(stopFailed("timeout")).toMatch(/may still be working/);
    expect(stopFailed("failed")).toBe("Couldn’t stop the lead and its agents. Try Stop again.");
  });
});

describe("receipts", () => {
  const m = (over: Partial<Sendable>): Sendable => ({ state: "sent", ...over });

  it("stay quiet: only your latest message says how it reached the lead", () => {
    expect(receiptFor(m({ delivery: "turn" }), false)).toBeUndefined();
    expect(receiptFor(m({}), true)).toEqual({ kind: "quiet", line: "sent" });
    expect(receiptFor(m({ delivery: "turn" }), true)).toEqual({ kind: "quiet", line: "delivered" });
    expect(receiptFor(m({ delivery: "steer" }), true)?.line).toMatch(/next step/);
    expect(receiptFor(m({ delivery: "queued" }), true)?.line).toMatch(/when it’s free/);
  });

  it("say where one was written when it isn't this app", () => {
    expect(receiptFor(m({ client: "cli" }), false)).toEqual({ kind: "quiet", line: "from cli" });
    expect(receiptFor(m({ client: "cli", delivery: "turn" }), true)).toEqual({ kind: "quiet", line: "delivered · from cli" });
    expect(receiptFor(m({ client: "app" }), false)).toBeUndefined();
  });

  it("keep saying, quietly, that a ⌘Enter message stopped the lead's step", () => {
    expect(receiptFor(m({ delivery: "now" }), false)).toEqual({ kind: "quiet", line: "delivered; the lead stopped its step to read this" });
    expect(receiptFor(m({ delivery: "now" }), true)).toEqual(receiptFor(m({ delivery: "now" }), false));
  });

  it("leave why the lead can't take it yet to the bot in the reply's place: the receipt says it is sent", () => {
    expect(receiptFor(m({ delivery: "queued" }), true)).toEqual({ kind: "quiet", line: "sent; the lead takes it when it’s free" });
    // One its machine may already have, a day on: what it waits on.
    expect(receiptFor(m({ delivery: "queued", waitingOn: "devbox" }), true)).toEqual({ kind: "quiet", line: "sent; it waits for devbox to come back online" });
  });

  it("tell a cut-off link, no answer, no hub and a refusal apart, each with its way out", () => {
    expect(receiptFor(m({ state: "pending" }), false)).toEqual({ kind: "quiet", line: "sending…" });
    expect(receiptFor(m({ state: "reconnecting" }), false)?.line).toMatch(/link to the workspace dropped/);
    expect(receiptFor(m({ state: "unanswered" }), false)).toMatchObject({ kind: "warn", acts: ["resend", "dismiss"] });
    // Written offline: it waits quietly and goes by itself, and can still be taken back.
    expect(receiptFor(m({ state: "queued" }), false)).toEqual({ kind: "quiet", line: "queued; sends when the connection is back", acts: ["edit", "dismiss"] });
    const refused = receiptFor(m({ state: "failed", error: { code: "forbidden", message: "This key can't send." } }), false);
    expect(refused).toEqual({ kind: "bad", line: "not sent: the workspace refused it", detail: "This key can't send.", acts: ["resend", "edit", "dismiss"] });
  });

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

  it("uploads files into it, refuses what the hub can't take, and says why", async () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: true, output: { attachmentId: "att-1", bytes: 3, sha256: "x" } })));
    d.attach("devbox/api", [new File(["png"], "shot.png", { type: "image/png" }), new File([new Uint8Array([0x7f, 0x45, 0x00, 0x01])], "blob.bin")]);
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached.every((a) => a.upload !== undefined)).toBe(true));
    const draft = d.store.getState()["devbox/api"];
    expect(draft?.attached.map((a) => [a.name, a.upload])).toEqual([["shot.png", { ok: true, ref: { attachmentId: "att-1", name: "shot.png", mime: "image/png", bytes: 3 } }]]);
    expect(draft?.error).toMatch(/blob.bin can't be sent: chats take images, PDFs/);
  });

  it("says at once why a file didn't upload, and Try again uploads it in its place", async () => {
    let fail = true;
    const d = createDrafts(
      layer(() => (fail ? Promise.resolve({ ok: false, error: { code: "unavailable", message: "The workspace's file store didn't answer." } }) : Promise.resolve({ ok: true, output: { attachmentId: "att-2", bytes: 5, sha256: "x" } }))),
    );
    d.attach("devbox/api", [new File(["notes"], "notes.txt", { type: "text/plain" })]);
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached[0]?.upload).toBeDefined());
    const failed = d.store.getState()["devbox/api"];
    expect(failed?.error).toMatch(/^notes.txt didn’t upload: The workspace's file store didn't answer/);
    expect(failed?.attached[0]?.file).toBeDefined();
    fail = false;
    d.retry("devbox/api", failed?.attached[0]?.local ?? -1);
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached[0]?.upload?.ok).toBe(true));
    const done = d.store.getState()["devbox/api"];
    expect(done?.error).toBeUndefined();
    expect(done?.attached.map((a) => [a.name, a.file])).toEqual([["notes.txt", undefined]]);
  });

  it("keeps a picture's square through Try again, uploading and done", async () => {
    let fail = true;
    const d = createDrafts(
      layer(() => (fail ? Promise.resolve({ ok: false, error: { code: "unavailable", message: "The workspace's file store didn't answer." } }) : Promise.resolve({ ok: true, output: { attachmentId: "att-3", bytes: 3, sha256: "x" } }))),
    );
    const picture = new File(["png"], "shot.png", { type: "image/png" });
    d.attach("devbox/api", [picture]);
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached[0]?.upload?.ok).toBe(false));
    // Its square, as the composer draws it once the picture decodes (no canvas here).
    const thumb = { src: "data:image/png;base64,AA==", picture };
    d.set("devbox/api", (x) => ({ ...x, attached: x.attached.map((a) => ({ ...a, thumb })) }));
    fail = false;
    d.retry("devbox/api", d.store.getState()["devbox/api"]?.attached[0]?.local ?? -1);
    expect(d.store.getState()["devbox/api"]?.attached[0]).toMatchObject({ name: "shot.png", thumb });
    expect(d.store.getState()["devbox/api"]?.attached[0]?.upload).toBeUndefined();
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached[0]?.upload?.ok).toBe(true));
    expect(d.store.getState()["devbox/api"]?.attached[0]?.thumb).toEqual(thumb);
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

  it("keeps a restored message's files within the per-message limit, and says how many didn't fit", () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: true, output: {} })));
    const ref = (n: number) => ({ attachmentId: `F${n}`, name: `f${n}.png`, mime: "image/png", bytes: 1 }) as const;
    d.restore("devbox/api", "one", Array.from({ length: 12 }, (_, i) => ref(i + 1)));
    d.restore("devbox/api", "two", Array.from({ length: 10 }, (_, i) => ref(i + 13)));
    const draft = d.store.getState()["devbox/api"];
    expect(draft?.attached).toHaveLength(20);
    expect(draft?.error).toMatch(/2 of its files didn’t fit/);
  });

  it("sends a 25 MB file in pieces in order, takes 20 files, and refuses a 21st or a larger one", async () => {
    const calls: Array<{ tool: string; input: Record<string, unknown> }> = [];
    let n = 0;
    const call = vi.fn((tool: string, input: Record<string, unknown>) => {
      calls.push({ tool, input });
      const bytes = calls.filter((c) => c.tool === "attachment_part").length * ATTACHMENT_PART_BYTES;
      return Promise.resolve(
        tool === "attachment_part"
          ? { ok: true, output: { uploadId: `U${"0".repeat(32)}`, bytes } }
          : { ok: true, output: { attachmentId: `F${++n}`, bytes: input["uploadId"] === undefined ? 2 : ATTACHMENT_MAX_BYTES, sha256: "x" } },
      );
    });
    const d = createDrafts({ call: call as unknown as DataLayer["call"] });
    const big = new File([new Uint8Array(ATTACHMENT_MAX_BYTES).fill(0x61)], "big.txt", { type: "text/plain" });
    const small = (i: number) => new File(["hi"], `note-${i}.txt`, { type: "text/plain" });
    d.attach("devbox/api", [big, ...Array.from({ length: 19 }, (_, i) => small(i))]);
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached.every((a) => a.upload !== undefined)).toBe(true));
    const draft = d.store.getState()["devbox/api"];
    expect(draft?.attached).toHaveLength(20);
    const first = draft?.attached[0]?.upload;
    expect(first?.ok === true ? { name: first.ref.name, mime: first.ref.mime, bytes: first.ref.bytes } : first).toEqual({ name: "big.txt", mime: "text/plain", bytes: ATTACHMENT_MAX_BYTES });
    const parts = calls.filter((c) => c.tool === "attachment_part");
    // A small first piece, then whole ones on a link this fast (transfer.ts pace), each from where the last ended.
    const sizes = parts.map((c) => atob(String(c.input["dataB64"])).length);
    expect(sizes).toEqual([FIRST_PIECE_BYTES, ...sizes.slice(1).map(() => ATTACHMENT_PART_BYTES)]);
    const ends = sizes.map((_, i) => sizes.slice(0, i + 1).reduce((a, b) => a + b, 0));
    expect(parts.map((c) => c.input["offset"])).toEqual([undefined, ...ends.slice(0, -1)]);
    // Each piece fits one call to main.
    expect(Math.max(...calls.map((c) => JSON.stringify(c.input).length))).toBeLessThan(MAX_CALL_INPUT_BYTES);
    const last = calls.find((c) => c.tool === "attachment_put" && c.input["uploadId"] !== undefined);
    expect(atob(String(last?.input["dataB64"])).length).toBe(ATTACHMENT_MAX_BYTES - (ends.at(-1) ?? 0));

    d.attach("devbox/api", [small(20)]);
    expect(d.store.getState()["devbox/api"]?.error).toBe("A message carries at most 20 files.");
    const e = createDrafts({ call: call as unknown as DataLayer["call"] });
    e.attach("devbox/web", [new File([new Uint8Array(ATTACHMENT_MAX_BYTES + 1)], "huge.pdf")]);
    expect(e.store.getState()["devbox/web"]?.error).toBe("huge.pdf is 25.0 MB; a file is at most 25 MB.");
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

  it("counts a file the hub refused as not uploaded", async () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: false, error: { code: "invalid", message: "too large" } })));
    d.attach("devbox/api", [new File(["hi"], "notes.txt", { type: "text/plain" })]);
    await vi.waitFor(() => expect(d.store.getState()["devbox/api"]?.attached[0]?.upload).toEqual({ ok: false, message: "too large" }));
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
});

describe("a quiet receipt as a mark", () => {
  const sent = (delivery?: "turn" | "steer" | "queued" | "now") => ({ state: "sent" as const, ...(delivery === undefined ? {} : { delivery }) });
  it("is a faint check while it goes, and the check as soon as the hub has it, the lead free or not", () => {
    expect(receiptMark({ state: "pending" }, true)).toMatchObject({ mark: "sending", word: "Sending" });
    expect(receiptMark(sent("queued"), true)).toEqual({ mark: "delivered", word: "Received", words: "Sent; the lead takes it when it’s free" });
    expect(receiptMark(sent("steer"), true)).toMatchObject({ mark: "delivered", word: "Delivered" });
    expect(receiptMark(sent("turn"), true)).toMatchObject({ mark: "delivered" });
    // Stopping the lead's step says so even on an older message.
    expect(receiptMark(sent("now"), false)).toMatchObject({ mark: "delivered", words: "Delivered; the lead stopped its step to read this" });
  });

  it("leaves trouble and anything to act on as its line, and an older message bare", () => {
    expect(receiptMark({ state: "failed" }, true)).toBeUndefined();
    expect(receiptMark({ state: "queued" }, true)).toBeUndefined();
    expect(receiptMark(sent("turn"), false)).toBeUndefined();
  });
});
