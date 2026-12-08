import { describe, expect, it } from "vitest";
import { allowCliLogin, parseLoginLink, type CliLoginDeps } from "./cliLogin";

const TOKEN = "abcdefghijklmnopqrstuvwxyz234567";

/** A workspace held at https://devbox.example:4790, answering /login/approve; each call's address and body kept. */
const fake = (allow: boolean, heldUrl: string | null = "https://devbox.example:4790") => {
  const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const told: string[] = [];
  const deps: CliLoginDeps = {
    held: () => (heldUrl === null ? null : { label: "Devbox", keyed: { url: heldUrl, key: "fld_app" } }),
    fetch: (url, init) => {
      const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<string, unknown>;
      calls.push({ url, auth: new Headers(init.headers).get("authorization"), body });
      const answer = body["allow"] === undefined ? { deviceName: "Sam's Mac", userCode: "ABCD-EFGH", workspace: heldUrl } : { status: body["allow"] ? "allowed" : "denied" };
      return Promise.resolve(Response.json(answer));
    },
    ask: () => Promise.resolve(allow),
    tell: (message) => void told.push(message),
  };
  return { deps, calls, told };
};

describe("allowCliLogin", () => {
  it("sends the app's key only to the workspace it holds, and allows only on Allow", async () => {
    // The link names the workspace by another spelling: the key goes to the saved address, not the link's.
    const link = parseLoginLink(`fleetd://login?hub=${encodeURIComponent("https://DEVBOX.example:4790/")}&token=${TOKEN}`);
    if (link === null) throw new Error("the link didn't parse");
    const yes = fake(true);
    await allowCliLogin(link, yes.deps);
    expect(yes.calls.map((c) => c.url)).toEqual(["https://devbox.example:4790/login/approve", "https://devbox.example:4790/login/approve"]);
    expect(yes.calls.every((c) => c.auth === "Bearer fld_app")).toBe(true);
    expect(yes.calls[1]?.body).toEqual({ token: TOKEN, allow: true });
    expect(yes.told).toEqual(["Sam's Mac is signed in"]);

    const no = fake(false);
    await allowCliLogin(link, no.deps);
    expect(no.calls[1]?.body).toEqual({ token: TOKEN, allow: false });

    const elsewhere = fake(true, null);
    await allowCliLogin(link, elsewhere.deps);
    expect(elsewhere.calls).toEqual([]);
  });

  it("reads only well-formed sign-in links", () => {
    expect(parseLoginLink(`fleetd://login?hub=https%3A%2F%2Fa.example&token=${TOKEN}`)).toEqual({ hub: "https://a.example", token: TOKEN });
    expect(parseLoginLink(`fleetd://login?hub=javascript%3Aalert(1)&token=${TOKEN}`)).toBeNull();
    expect(parseLoginLink("fleetd://login?hub=https%3A%2F%2Fa.example&token=short")).toBeNull();
    expect(parseLoginLink(`fleetd://pair?hub=https%3A%2F%2Fa.example&code=ABCD-EFGH`)).toBeNull();
  });
});
