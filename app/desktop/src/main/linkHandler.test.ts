import { describe, expect, it } from "vitest";
import { IPC } from "../shared/channels";
import { parseRequest } from "../shared/ipc";

describe("the page's link-handler request", () => {
  it("reads, or claims after a failed pairing link, but can't fake a first run", () => {
    expect(parseRequest(IPC.appLinkHandler, [null]).ok).toBe(true);
    expect(parseRequest(IPC.appLinkHandler, ["user"]).ok).toBe(false);
    expect(parseRequest(IPC.appLinkHandler, ["pair-failed"]).ok).toBe(true);
    expect(parseRequest(IPC.appLinkHandler, ["first-run"]).ok).toBe(false);
    expect(parseRequest(IPC.appLinkHandler, []).ok).toBe(false);
  });
});
