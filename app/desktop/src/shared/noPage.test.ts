import { describe, expect, it } from "vitest";
import { noPageYet } from "./noPage";

describe("a live browser no page was opened in yet", () => {
  it("says so in place of Chrome's empty white page, until its agent opens one", () => {
    expect(noPageYet("about:blank", false)).toBe("No page is open yet. It shows here once the agent opens one.");
    expect(noPageYet("http://127.0.0.1:5173/", false)).toBeUndefined();
  });
  it("names no agent on a browser a person opened", () => {
    expect(noPageYet("about:blank", true)).toBe("No page is open yet.");
  });
  it("leaves the picture alone when its frame names no address", () => {
    expect(noPageYet(undefined, false)).toBeUndefined();
  });
});
