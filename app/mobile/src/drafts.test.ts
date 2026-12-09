import { describe, expect, it } from "vitest";
import { EXPIRED, UPLOAD_KEPT_MS, emptyDraft, expired, kept, parseDrafts, settled, type Draft, type DraftFile } from "./drafts";

const ref = (id: number) => ({ attachmentId: `a${String(id)}`, name: `photo-${String(id)}.jpg`, mime: "image/jpeg", bytes: 10 }) as NonNullable<DraftFile["ref"]>;
const NOW = Date.UTC(2026, 10, 7, 9);
const HOUR = 3600 * 1000;
const photo = (id: number, extra: { error?: string; uploadedAt?: number } = {}): DraftFile => ({ id, name: `photo-${String(id)}.jpg`, image: `file:///p${String(id)}.jpg`, progress: 1, ref: ref(id), uploadedAt: NOW - HOUR, ...extra });
/** Picked, still on its way to the hub. */
const uploading = (id: number): DraftFile => ({ id, name: `photo-${String(id)}.jpg`, image: `file:///p${String(id)}.jpg`, progress: 0.4 });
const reply = { id: "m7", part: 0, who: "Ada", quote: "Deploy it now?" };

describe("kept and parseDrafts", () => {
  it("survives a restart with its words, its quote and the files the hub has", () => {
    const draft: Draft = { text: "see these", reply, files: [photo(1), uploading(2), photo(3, { error: "Too big." })] };
    const back = parseDrafts(JSON.parse(JSON.stringify(kept({ "m1/a": draft }))) as unknown, NOW);
    expect(back).toEqual({ "m1/a": { text: "see these", reply, files: [photo(1)] } });
  });

  it("keeps valid mention spans across a restart and drops stale ones", () => {
    const draft: Draft = {
      text: "Hey @Shop and @Ada",
      reply: undefined,
      files: [],
      mentions: [
        { kind: "bot", machineId: "m1", projectId: "shop", label: "Shop", start: 4, end: 9 },
        { kind: "person", personId: "pr_ada", label: "Ada", start: 14, end: 18 },
        { kind: "person", personId: "pr_stale", label: "Stale", start: 0, end: 6 },
      ],
    };
    const back = parseDrafts(JSON.parse(JSON.stringify(kept({ "m1/a": draft }))) as unknown, NOW);
    expect(back["m1/a"]?.mentions).toEqual([
      { kind: "bot", machineId: "m1", projectId: "shop", label: "Shop", start: 4, end: 9 },
      { kind: "person", personId: "pr_ada", label: "Ada", start: 14, end: 18 },
    ]);
  });
});

describe("expired", () => {
  const draft: Draft = { text: "the photos from Friday", reply: undefined, files: [photo(1, { uploadedAt: NOW - 30 * HOUR }), photo(2)] };
  const again = { id: 1, name: "photo-1.jpg", image: "file:///p1.jpg", progress: 0, error: EXPIRED };

  it("asks for an upload the hub has deleted to be attached again, and keeps the rest", () => {
    expect(expired(draft, NOW)).toEqual({ ...draft, files: [again, photo(2)] });
    expect(expired(draft, NOW - 8 * HOUR)).toBe(draft);
    // An hour before the hub's 24 h, so a send on its way doesn't find it gone.
    expect(expired({ ...emptyDraft, files: [photo(3, { uploadedAt: NOW - UPLOAD_KEPT_MS })] }, NOW).files[0]?.error).toBe(EXPIRED);
  });
});

describe("settled", () => {

  it("puts the files back, the failed one marked and the others kept, and says why", () => {
    const r = settled([photo(1), uploading(2)], [{ name: "photo-1.jpg", ref: ref(1), uploadedAt: NOW }, { name: "photo-2.jpg", error: "The workspace is offline." }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe("The workspace is offline.");
    expect(r.files[0]?.ref).toEqual(ref(1));
    expect(r.files[1]).toEqual({ id: 2, name: "photo-2.jpg", image: "file:///p2.jpg", progress: 0, error: "The workspace is offline." });
  });
});
