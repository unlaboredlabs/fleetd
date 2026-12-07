import { describe, expect, it } from "vitest";
import { fetchRelease } from "./update-release";

describe("the release file", () => {

  it("reads it beside the feed, and never rejects when it can't be read", async () => {
    const asked: string[] = [];
    const found = ((url: string) => {
      asked.push(url);
      return Promise.resolve(Response.json({ cliVersion: "0.6.0", appVersion: "0.5.1" }));
    }) as typeof fetch;
    expect(await fetchRelease("https://example.com/feed", found)).toEqual({ cli: "0.6.0", app: "0.5.1" });
    expect(asked).toEqual(["https://example.com/feed/release.json"]);

    const missing = (() => Promise.resolve(new Response("", { status: 404 }))) as typeof fetch;
    expect(await fetchRelease("https://example.com/feed", missing)).toEqual({ cli: null, app: null });
    const offline = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      expect(await fetchRelease("https://example.com/feed", offline)).toEqual({ cli: null, app: null });
    } finally {
      console.warn = warn;
    }
  });
});
