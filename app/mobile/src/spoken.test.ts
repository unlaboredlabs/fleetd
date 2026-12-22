import { describe, expect, it } from "vitest";
import type { ChatItem } from "./desktop";
import { arrivedReplies, bubbleActions, spokenText } from "./spoken";

describe("spokenText and bubbleActions", () => {
  it("fast-paths plain text bubbles with no code blocks or links", () => {
    const plain = "Looks good — ship that patch once CI finishes.";
    expect(bubbleActions(plain)).toEqual([]);
    expect(spokenText(plain)).toBe(plain);
    // Repeated reads return the same cached result cleanly.
    expect(bubbleActions(plain)).toEqual([]);
    expect(spokenText(plain)).toBe(plain);
  });

  it("extracts fenced code blocks and web links when present", () => {
    const md = "See [docs](https://fleetd.sh/docs) and run:\n```sh\nbun test\n```\nAlso https://example.com/status";
    const acts = bubbleActions(md);
    expect(acts).toEqual([
      { t: "open", label: "Open fleetd.sh", url: "https://fleetd.sh/docs" },
      { t: "open", label: "Open example.com", url: "https://example.com/status" },
      { t: "copy", label: "Copy Code", text: "bun test" },
    ]);
    expect(spokenText(md)).toContain("docs");
    expect(spokenText(md)).toContain("bun test");
  });
});

describe("arrivedReplies", () => {
  it("says a proposed bot by its name and repo, not as a file", () => {
    const heard = (input: Record<string, unknown>) => {
      const preview = { title: "Create the bot", server: "fleetd", tool: "project_propose", action: "write", input: JSON.stringify({ machineId: "m1", path: "/home/devbox/garden", ...input }) };
      const item = {
        key: "m1",
        author: "lead",
        kind: "message",
        state: "final",
        text: "",
        message: { item: { kind: "command_approval", requestId: "r1", machineId: "m1", state: "open", permission: { requestId: "p1", threadId: "t1", toolName: "mcp__fleetd__project_propose", summary: "", preview } } },
      } as unknown as ChatItem;
      const arrival = {} as never;
      return arrivedReplies(new Set(), { get: () => arrival } as unknown as ReadonlyMap<string, never>, [item], "Storefront");
    };
    expect(heard({ title: "Garden" })).toEqual(["Storefront: Garden, new bot"]);
    expect(heard({ title: "Garden", repo: "acme/garden" })).toEqual(["Storefront: Garden, new bot on acme/garden"]);
  });
});
