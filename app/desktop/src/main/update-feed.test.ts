import { describe, expect, it } from "vitest";
import { feedUrl } from "./update-feed";

const EDGE = "https://github.com/unlaboredlabs/fleetd/releases/download/edge";

describe("feedUrl", () => {
  it("reads the edge release, where every build is published, whatever the running build's version", () => {
    expect(feedUrl(undefined)).toBe(EDGE);
  });

  it("ignores an override that anyone on the path could answer", () => {
    for (const raw of ["http://mirror.example/fleetd", "http://127.0.0.1.evil.example", "file:///tmp/feed", "not a url", ""]) {
      expect(feedUrl(raw)).toBe(EDGE);
    }
  });
});
