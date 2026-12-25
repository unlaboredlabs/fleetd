// Screen readers hear human words for replies with cards — the card's question and buttons, or omitted — never raw JSON.
import { describe, expect, it } from "vitest";
import type { ChatBlock, ChatPart } from "../../../shared/contracts";
import type { ChatItem } from "../../src/data/chat";
import { heardWords, nextHeard } from "./heard";

const fence = (block: object) => `\`\`\`fleetd-block\n${JSON.stringify(block)}\n\`\`\``;

const reply = (id: string, text: string, parts?: ChatPart[]): ChatItem => ({
  id,
  author: "lead",
  kind: "message",
  text,
  at: "2026-12-25T22:05:00.000Z",
  state: "sent",
  attachments: [],
  message: {
    messageId: id,
    projectRef: { machineId: "devbox", projectId: "p1" },
    seq: Number(id.slice(1)) || 1,
    author: "lead",
    text,
    attachments: [],
    createdAt: "2026-12-25T22:05:00.000Z",
    state: "final",
    ...(parts ? { parts } : {}),
  },
});

describe("heardWords & nextHeard", () => {
  it("reads a GitHub connect ask card as its question and buttons, never JSON", () => {
    const block: ChatBlock = { v: 1, kind: "ask", connect: "github", repo: "acme/private", question: "To check acme/private" };
    const card = fence(block);
    const text = `I need access first.\n\n${card}`;
    const parts: ChatPart[] = [
      { start: 0, end: 20 },
      { start: 22, end: text.length, block },
    ];
    const spoken = nextHeard({ last: "m1", words: "" }, [reply("m1", "Hi"), reply("m2", text, parts)], true).words;
    expect(spoken).toContain("I need access first.");
    expect(spoken).toContain("To check acme/private");
    expect(spoken).toContain("Choose repositories");
    expect(spoken).toContain("Dismiss");
    expect(spoken).not.toContain('"v":1');
    expect(spoken).not.toContain('"kind"');
    expect(spoken).not.toContain("{");

    // Even without pre-parsed parts, raw fleetd-block text never leaks JSON.
    const raw = heardWords(text);
    expect(raw).toContain("To check acme/private");
    expect(raw).toContain("Dismiss");
    expect(raw).not.toContain('"kind"');
    expect(raw).not.toContain("{");
  });

  it("reads other ask cards (connect, options, approve/deny) as words and buttons", () => {
    const google = heardWords(fence({ v: 1, kind: "ask", connect: "google", question: "To read your mail" }));
    expect(google).toContain("To read your mail");
    expect(google).toContain("Connect Google");
    expect(google).toContain("Dismiss");
    expect(google).not.toContain("{");

    const options = heardWords(fence({ v: 1, kind: "ask", question: "Which color?", options: ["Blue", "Green"] }));
    expect(options).toContain("Which color?");
    expect(options).toContain("Blue");
    expect(options).toContain("Green");
    expect(options).toContain("Dismiss");
    expect(options).not.toContain("{");

    const approve = heardWords(fence({ v: 1, kind: "ask", question: "Deploy now?" }));
    expect(approve).toContain("Deploy now?");
    expect(approve).toContain("Approve");
    expect(approve).toContain("Deny");
    expect(approve).toContain("Dismiss");
    expect(approve).not.toContain("{");
  });

  it("never reads any card kind or broken block fence as JSON", () => {
    const blocks: object[] = [
      { v: 1, kind: "pr", repo: "acme/web", number: 42 },
      { v: 1, kind: "table", title: "Latency", columns: ["Route", "ms"], rows: [["/home", "12"]] },
      { v: 1, kind: "checklist", title: "Steps", items: [{ text: "Build", done: true }] },
      { v: 1, kind: "chart", title: "Requests", x: ["Mon"], series: [{ name: "OK", values: [10] }] },
      { v: 1, kind: "diff", files: [{ path: "a.ts", hunks: ["+ok"] }] },
      { v: 1, kind: "agent", taskId: "T1" },
      { v: 1, kind: "image", attachmentId: "att1", caption: "Home screen" },
      { v: 1, kind: "clip", attachmentId: "att2" },
      { v: 1, kind: "file", attachmentId: "att3" },
      { v: 1, kind: "preview", name: "k7p2m4q9x3wd" },
    ];
    for (const block of blocks) {
      const text = `Update.\n\n${fence(block)}`;
      const parts: ChatPart[] = [
        { start: 0, end: 7 },
        { start: 9, end: text.length, block: block as ChatBlock },
      ];
      for (const out of [heardWords(text, parts), heardWords(text)]) {
        expect(out).not.toContain('"v":1');
        expect(out).not.toContain('"kind"');
        expect(out).not.toContain("{");
      }
    }
    const malformed = heardWords("Here.\n\n```fleetd-block\n{not valid json\n```");
    expect(malformed).toBe("Lead: Here.");
    expect(malformed).not.toContain("{");

    // Untagged / json fence holding a promoted block is never read as JSON either.
    const promoted = heardWords('Done.\n\n```json\n{"v":1,"kind":"ask","question":"Continue?"}\n```');
    expect(promoted).toContain("Continue?");
    expect(promoted).not.toContain("{");
  });
});
