import { describe, expect, it } from "vitest";
import type { ProjectSummary, WorkspaceFindOutput } from "./desktop";
import { allHits, exactKindsFirst, findShown, foundOf } from "./found";
import type { MessageHit } from "./search";

const club = { machineId: "devbox", projectId: "club" };
const gone = { machineId: "devbox", projectId: "gone" };
const projects = { "devbox/club": { ...club, title: "Riverside clubs" } as unknown as ProjectSummary };

const out: WorkspaceFindOutput = {
  reports: [
    { projectRef: club, name: "booking-software", title: "Choosing booking software", format: "markdown", version: 2, at: "2026-12-02T10:00:00Z", titleMarks: [], line: { text: "Ask the landlord", marks: [[8, 16]] } },
    { projectRef: gone, name: "old", title: "The landlord", format: "html", version: 1, at: "2026-12-01T10:00:00Z", titleMarks: [[4, 12]] },
  ],
  files: Array.from({ length: 7 }, (_, i) => ({
    projectRef: club,
    file: { attachmentId: `F${String(i + 1)}`, name: `Landlord ${String(i + 1)}.pdf`, mime: "application/pdf", bytes: 10, at: "2026-12-02T10:00:00Z", messageId: "m1" },
    nameMarks: [[0, 8]] as [number, number][],
  })) as unknown as WorkspaceFindOutput["files"],
  messages: [
    { projectRef: club, hit: { messageId: "m9", seq: 9, author: "human", createdAt: "2026-12-03T10:00:00Z", text: "The landlord said yes", marks: [[4, 12]] } },
    { projectRef: club, hit: { messageId: "m8", seq: 8, author: "lead", createdAt: "2026-12-02T10:00:00Z", text: "Slides for the landlord", marks: [[15, 23]] } },
    { projectRef: gone, hit: { messageId: "x1", seq: 1, author: "lead", createdAt: "2026-12-02T10:00:00Z", text: "landlord", marks: [[0, 8]] } },
  ] as unknown as WorkspaceFindOutput["messages"],
};

describe("what the hub finds", () => {
  it("shows reports, files and messages of the bots here, and who wrote a message", () => {
    const found = foundOf(out, projects, "me");
    expect(found.reports.map((r) => [r.key, r.title, r.line?.text])).toEqual([["devbox/club", "Choosing booking software", "Ask the landlord"]]);
    expect(found.files).toHaveLength(5);
    expect(found.files[0]).toMatchObject({ t: "file", title: "Landlord 1.pdf", marks: [[0, 8]] });
    expect(found.messages.map((m) => [m.messageId, m.who])).toEqual([
      ["m9", "You"],
      ["m8", undefined],
    ]);
    expect(found.indexing).toBe(false);
  });

  it("adds to the phone's own hits, each message once and newest first", () => {
    const held = (messageId: string, at: string): MessageHit => ({ key: "devbox/club", messageId, seq: 1, at, author: "lead", snippet: "landlord", marks: [[0, 8]] });
    const own = [held("m10", "2026-12-04T10:00:00Z"), held("m8", "2026-12-02T10:00:00Z")];
    expect(allHits(foundOf(out, projects, "me").messages, own, "landlord").map((h) => h.messageId)).toEqual(["m10", "m9", "m8"]);
    expect(allHits([], own, "landlord")).toEqual(own);
  });

  it("puts what says the words in a row before what holds them apart", () => {
    const hit = (messageId: string, at: string, snippet: string): MessageHit => ({ key: "devbox/club", messageId, seq: 1, at, author: "lead", snippet, marks: [] });
    const hub = [hit("old", "2026-10-01T10:00:00Z", "…the Lantern Festival opens"), hit("apart", "2026-12-04T10:00:00Z", "a festival, by lantern")];
    const held = [hit("newer", "2026-11-01T10:00:00Z", "lantern festival again")];
    expect(allHits(hub, held, "lantern fest").map((h) => h.messageId)).toEqual(["newer", "old", "apart"]);
    const kinds = [
      { texts: ["Festival plan", "each lantern"], rows: ["report"] },
      { texts: [undefined], rows: [] },
      { texts: ["the lantern festival"], rows: ["message"] },
    ];
    expect(exactKindsFirst("lantern festival", kinds)).toEqual(["message", "report"]);
    // One word: every kind holds it as well as another.
    expect(exactKindsFirst("lantern", kinds)).toEqual(["report", "message"]);
  });

  it("asks only a live hub that can", () => {
    expect(findShown({ phase: "live", features: ["workspace_find"] } as never)).toBe(true);
    expect(findShown({ phase: "live", features: [] } as never)).toBe(false);
    expect(findShown({ phase: "connecting" } as never)).toBe(false);
  });
});
