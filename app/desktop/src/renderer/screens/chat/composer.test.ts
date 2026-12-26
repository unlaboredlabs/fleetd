import { describe, expect, it, vi } from "vitest";
import type { DataLayer } from "../../src/data/queries";
import { checkMessage, MAX_CHARS } from "./composerModel";
import { createDrafts, emptyDraft, followDrafts, leaveDrafts, persistDrafts, readSaved } from "./drafts";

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

  it("takes back files sent alone without touching the words already in the box", () => {
    const d = createDrafts(layer(() => Promise.resolve({ ok: true, output: {} })));
    d.set("devbox/api", (x) => ({ ...x, text: "and also" }));
    d.restore("devbox/api", "", [{ attachmentId: "F1", name: "shot.png", mime: "image/png", bytes: 68 }]);
    const draft = d.store.getState()["devbox/api"];
    expect(draft?.text).toBe("and also");
    expect(draft?.attached.map((a) => a.name)).toEqual(["shot.png"]);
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

describe("what can be sent", () => {
  it("is words, files alone, or both; never nothing, and never more than the limit", () => {
    expect(checkMessage(" go ", 0)).toEqual({ ok: true, text: "go" });
    expect(checkMessage("  \n", 1)).toEqual({ ok: true, text: "" });
    expect(checkMessage("  \n", 0)).toEqual({ ok: false, reason: "" });
    expect(checkMessage("x".repeat(MAX_CHARS + 1), 1).ok).toBe(false);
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

  it("drops the words kept for a hub that left the app, typed in this window or only kept, and keeps those of the hubs still here", () => {
    const storage = memory();
    // Kept by an earlier run, for a project of the hub that leaves and one of a hub that stays; no chat opened since.
    storage.kept.set("fleetd.drafts.v1", JSON.stringify({ "devbox/api": "for the first account’s bot", "laptop/notes": "stays" }));
    leaveDrafts(new Set(["laptop/notes"]), storage, new Map());
    expect(readSaved(storage)).toEqual({ "laptop/notes": "stays" });
    // With chats open: words in the box, still being typed, and a file, on both hubs' drafts in the window.
    const [a, b] = [createDrafts(layer, readSaved(storage)), createDrafts(layer, readSaved(storage))];
    const boxes = new Map([a, b].map((d) => [d, persistDrafts(d, storage)]));
    a.set("devbox/api", (x) => ({ ...x, text: "unsent" }));
    a.set("devbox/web", () => ({ text: "", attached: [{ local: 0, name: "plan.pdf", bytes: 9 }] }));
    a.type("devbox/api", "unsent, and more");
    b.set("devbox/docs", (x) => ({ ...x, text: "kept by the other hub’s drafts" }));
    for (const flush of boxes.values()) flush();
    leaveDrafts(new Set(["laptop/notes"]), storage, boxes);
    expect(readSaved(storage)).toEqual({ "laptop/notes": "stays" });
    expect([a, b].map((d) => [d.store.getState(), d.allTexts()])).toEqual([
      [{ "laptop/notes": { text: "stays", attached: [] } }, { "laptop/notes": "stays" }],
      [{ "laptop/notes": { text: "stays", attached: [] } }, { "laptop/notes": "stays" }],
    ]);
    // Nothing of it comes back with the next keystroke anywhere, and the last hub leaving leaves nothing.
    b.set("laptop/notes", (x) => ({ ...x, text: "stays, longer" }));
    for (const flush of boxes.values()) flush();
    expect(readSaved(storage)).toEqual({ "laptop/notes": "stays, longer" });
    leaveDrafts(new Set(), storage, boxes);
    expect(storage.kept.has("fleetd.drafts.v1")).toBe(false);
    expect(a.get("laptop/notes")).toEqual(emptyDraft);
  });

  it("keeps the words of a hub that stays when another leaves, whichever of their boxes opened first or wrote last", () => {
    // Each hub's box in a window starts from the one key and writes to it: a box writes only what changed in it.
    const storage = memory();
    storage.kept.set("fleetd.drafts.v1", JSON.stringify({ "devbox/api": "kept for the hub that leaves" }));
    const stays = createDrafts(layer, readSaved(storage));
    const leaves = createDrafts(layer, readSaved(storage));
    const boxes = new Map([stays, leaves].map((d) => [d, persistDrafts(d, storage)]));
    stays.set("laptop/notes", (x) => ({ ...x, text: "stays" }));
    for (const flush of boxes.values()) flush();
    expect(readSaved(storage)).toEqual({ "devbox/api": "kept for the hub that leaves", "laptop/notes": "stays" });
    // The leaving hub's box never held the other's words: its last write takes only its own away.
    leaveDrafts(new Set(["laptop/notes"]), storage, boxes);
    expect(readSaved(storage)).toEqual({ "laptop/notes": "stays" });
    for (const flush of boxes.values()) flush();
    expect(readSaved(storage)).toEqual({ "laptop/notes": "stays" });

    // The other order, from nothing kept: the leaving hub's box opened first and is still being typed in.
    const fresh = memory();
    const [first, second] = [createDrafts(layer, readSaved(fresh)), createDrafts(layer, readSaved(fresh))];
    const pair = new Map([first, second].map((d) => [d, persistDrafts(d, fresh)]));
    second.set("laptop/notes", (x) => ({ ...x, text: "stays too" }));
    for (const flush of pair.values()) flush();
    first.set("devbox/api", (x) => ({ ...x, text: "typed a moment before signing out" }));
    leaveDrafts(new Set(["laptop/notes"]), fresh, pair);
    expect(readSaved(fresh)).toEqual({ "laptop/notes": "stays too" });
    // And with no one leaving: typing in one hub's box leaves the other's words on the key.
    first.set("devbox/web", (x) => ({ ...x, text: "more" }));
    for (const flush of pair.values()) flush();
    expect(readSaved(fresh)).toEqual({ "laptop/notes": "stays too", "devbox/web": "more" });
  });

  const bot = "devbox/api";
  const ref = { attachmentId: "F1", name: "booking.png", mime: "image/png" as const, bytes: 1200 };
  const uploaded = { local: 0, name: ref.name, bytes: ref.bytes, upload: { ok: true as const, ref }, at: Date.now(), thumb: { src: "data:image/png;base64,AA==" } };

  it("keeps an attached picture with its words, or alone, and drops it once it is sent", () => {
    const storage = memory();
    const d = createDrafts(layer);
    const flush = persistDrafts(d, storage);
    d.set(bot, () => ({ text: "This is my old booking page", attached: [uploaded] }));
    d.set("devbox/web", () => ({ text: "", attached: [uploaded] }));
    flush();
    const back = createDrafts(layer, readSaved(storage));
    expect(back.get(bot)).toMatchObject({ text: "This is my old booking page", attached: [{ name: "booking.png", upload: { ok: true, ref }, thumb: uploaded.thumb }] });
    expect(back.get(bot).error).toBeUndefined();
    expect(back.get("devbox/web").attached).toHaveLength(1);
    const locals = [bot, "devbox/web"].map((k) => back.get(k).attached[0]?.local);
    expect(new Set(locals).size).toBe(2);
    d.set(bot, () => emptyDraft);
    d.set("devbox/web", () => emptyDraft);
    flush();
    expect(readSaved(storage)).toEqual({});
  });

  it("says which file wasn't kept: one that never reached the workspace, or that it has since deleted", () => {
    const storage = memory();
    const d = createDrafts(layer);
    const flush = persistDrafts(d, storage);
    d.set(bot, () => ({ text: "look", attached: [{ local: 0, name: "half.png", bytes: 9 }] }));
    d.set("devbox/web", () => ({ text: "look", attached: [{ ...uploaded, at: Date.now() - 25 * 3600 * 1000 }] }));
    flush();
    const back = createDrafts(layer, readSaved(storage));
    expect(back.get(bot)).toMatchObject({ text: "look", attached: [], error: "half.png wasn’t kept. Attach it again." });
    expect(back.get("devbox/web")).toMatchObject({ text: "look", attached: [], error: "booking.png wasn’t kept. Attach it again." });
  });

  it("follows another tab's files: sent there they are gone here, and one still going up here stays", () => {
    const storage = memory();
    const there = createDrafts(layer);
    const flush = persistDrafts(there, storage);
    there.set(bot, () => ({ text: "look", attached: [uploaded] }));
    flush();
    const json = storage.kept.get("fleetd.drafts.v1") ?? "";
    const here = createDrafts(layer);
    const target = new EventTarget();
    followDrafts(here, target);
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "fleetd.drafts.v1", oldValue: null, newValue: json }));
    expect(here.get(bot).attached.map((a) => a.name)).toEqual(["booking.png"]);
    here.set(bot, (x) => ({ ...x, attached: [...x.attached, { local: 99, name: "mine.png", bytes: 9 }] }));
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "fleetd.drafts.v1", oldValue: json, newValue: null }));
    expect(here.get(bot)).toMatchObject({ text: "", attached: [{ name: "mine.png" }] });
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
