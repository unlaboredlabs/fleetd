import { describe, expect, it } from "vitest";
import { RETURN_PAGE, returnPageFor, returnResponse } from "../../../../fleetd/src/shared/oauth_return.ts";
import { installationIn, installPage, installReturn, wayBack } from "../shared/hostInstall";

const page = { returnPage: true, returnPageUrl: RETURN_PAGE };

describe("the way back from a git host's install page", () => {
  it("is the workspace's own https address, else the return page's address for this workspace, else none", () => {
    expect(installReturn({ ...page, https: "https://devbox.tail1234.ts.net/" }, "devbox:4790")).toBe("https://devbox.tail1234.ts.net/oauth/callback");
    expect(installReturn(page, "https://fleetd.example.com")).toBe("https://fleetd.example.com/oauth/callback");
    expect(installReturn(page, "devbox:4790")).toBe(returnPageFor("http://devbox:4790"));
    expect(installReturn({ ...page, returnPage: false }, "devbox:4790")).toBeUndefined();
    // The return page forwards only to a private address, so it is never offered another.
    expect(installReturn(page, "http://fleetd.example.com:4790")).toBeUndefined();
  });

  it("takes a socket's address as the browser's", () => {
    expect(installReturn(page, "ws://devbox:4790/app")).toBe(returnPageFor("http://devbox:4790"));
    expect(installReturn(page, "wss://fleetd.example.com/app")).toBe("https://fleetd.example.com/oauth/callback");
  });

  it("offers the return page's switch only where that page can forward", () => {
    const off = { ...page, returnPage: false };
    expect([wayBack(off, "devbox:4790"), wayBack(off, "http://fleetd.example.com:4790"), wayBack(page, "http://fleetd.example.com:4790")]).toEqual(["switch", "https", "https"]);
  });

  it("goes through the return page to the workspace the app is registered for, whichever address this app uses", () => {
    const back = installReturn(page, "ws://devbox:4790/app") ?? "";
    const url = new URL(installPage("https://host.example/apps/install?client_id=app_1", back));
    expect(url.searchParams.get("client_id")).toBe("app_1");
    const state = url.searchParams.get("state") ?? "";
    // GitCafe takes at most 256 of letters, digits, `.`, `_`, `~` and `-`.
    expect(state).toMatch(/^[A-Za-z0-9._~-]{16,256}$/u);
    const sent = returnResponse(`${back}?installation_id=inst_1&state=${state}`);
    expect(sent.headers.get("location")).toBe(`http://devbox:4790/oauth/callback?installation_id=inst_1&state=${state}`);
  });

  it("reads the id from what is pasted: the id, or the whole address", () => {
    expect(installationIn("  inst_1\n")).toBe("inst_1");
    expect(installationIn("https://devbox.example/oauth/callback?installation_id=inst_1&org=acme&state=s")).toBe("inst_1");
    expect(installationIn("https://devbox.example/oauth/callback?org=acme")).toBeUndefined();
    expect(installationIn("two words")).toBeUndefined();
  });
});
