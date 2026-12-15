import { describe, expect, it } from "vitest";
import { feedUrl } from "./update-feed";

const EDGE = "https://github.com/unlaboredlabs/fleetd/releases/download/edge";

describe("feedUrl", () => {
  it("ignores an override that anyone on the path could answer", () => {
    for (const raw of ["http://mirror.example/fleetd", "http://127.0.0.1.evil.example", "file:///tmp/feed", "not a url", ""]) {
      expect(feedUrl(raw)).toBe(EDGE);
    }
  });
});
