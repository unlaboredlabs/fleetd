import { describe, expect, it, vi } from "vitest";
import type { DataLayer } from "../../src/data/queries";
import { createDrafts, emptyDraft, followDrafts, persistDrafts, readSaved } from "./drafts";

describe("a bot's draft", () => {
  const layer = (answer: () => Promise<unknown>) => ({ call: vi.fn(answer) as unknown as DataLayer["call"] });

  it("takes back a message that didn't go with its files, after words already in the box", () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: true, output: {} })));
    d.set("devbox/api", (x) => ({ ...x, text: "and also" }));
    const ref = { attachmentId: "F1", name: "shot.png", mime: "image/png", bytes: 68 } as const;
    d.restore("devbox/api", "see this", [ref]);
    const draft = d.store.getState()["devbox/api"];
    expect(draft?.text).toBe("and also\n\nsee this");
    expect(draft?.attached.map((a) => [a.name, a.bytes, a.upload])).toEqual([["shot.png", 68, { ok: true, ref }]]);
  });

  it("puts a message back in the box when a file sent mid-upload fails, saying which, with Try again", async () => {
    const upload = Promise.withResolvers<unknown>();
    const d = createDrafts(layer(() => upload.promise));
    d.attach("devbox/api", [new File(["notes"], "notes.txt", { type: "text/plain" })]);
    const attached = d.store.getState()["devbox/api"]?.attached ?? [];
    d.set("devbox/api", () => emptyDraft);
    const files = d.whenUploaded("devbox/api", "read this", attached);
    upload.resolve({ ok: false, error: { code: "unavailable", message: "The workspace's file store didn't answer." } });
    expect(await files).toBeUndefined();
    expect(d.busy()).toBe(false);
    const back = d.store.getState()["devbox/api"];
    expect(back?.text).toBe("read this");
    expect(back?.error).toBe("notes.txt didn’t upload: The workspace's file store didn't answer. Remove it to send.");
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
    const storage = memory();
    const d = createDrafts(layer);
    const flush = persistDrafts(d, storage);
    d.set("devbox/api", (x) => ({ ...x, text: "typed just now" }));
    flush();
    expect(readSaved(storage)).toEqual({ "devbox/api": "typed just now" });
    d.set("devbox/api", () => emptyDraft);
    flush();
    expect(readSaved(storage)).toEqual({});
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
});
