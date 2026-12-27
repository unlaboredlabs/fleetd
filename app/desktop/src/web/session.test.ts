// The web app's calls to fleetd cloud's /web/* (session.ts), with fetch faked.
import { describe, expect, it } from "vitest";
import { afterKeptStart, nextDue, readSession, renewPath, signInPath, webCall, type Fetch } from "./session";

const answering =
  (response: () => Response, seen: Array<RequestInit | undefined> = []): Fetch =>
  (_path, init) => {
    seen.push(init);
    return Promise.resolve(response());
  };

describe("readSession", () => {
  it("is signed out on a 401, and says what went wrong otherwise, never a bare fetch error", async () => {
    expect(await readSession(answering(() => new Response(null, { status: 401 })))).toEqual({ ok: false, signedOut: true });
    expect(await readSession(() => Promise.reject(new TypeError("Failed to fetch")))).toEqual({ ok: false, failure: { code: "offline", message: "Can't reach fleetd cloud.", fix: "Check your connection, then try again." } });
    expect(await readSession(answering(() => Response.json({ code: "limit", message: "Too many sign-ins." }, { status: 429 })))).toEqual({ ok: false, failure: { code: "limit", message: "Too many sign-ins." } });
    const odd = await readSession(answering(() => Response.json({ email: 3 })));
    expect(!odd.ok && odd.signedOut !== true ? odd.failure.message : "").toMatch(/doesn't read/u);
  });

  it("reads the workspaces whose company sign-in is due again, which a kept page then starts over for", async () => {
    const teams = [{ id: "t2", name: "Lea", url: "https://lea.fleetd.dev" }];
    const due = await readSession(answering(() => Response.json({ email: "lea@acme.com", teams, renew: [{ id: "t1", name: "Acme", url: "https://acme.fleetd.dev" }] })));
    if (!due.ok) throw new Error("the session wasn't read");
    expect(due.session.renew).toEqual([{ id: "t1", name: "Acme" }]);
    expect(afterKeptStart({ email: "lea@acme.com", teams }, due)).toBe("fresh");
    const none = await readSession(answering(() => Response.json({ email: "lea@acme.com", teams })));
    expect(afterKeptStart({ email: "lea@acme.com", teams }, none)).toBe("keep");
  });
});

describe("webCall", () => {
  it("sends the cookie on this origin only, with the web header, and follows no redirect", async () => {
    const seen: Array<RequestInit | undefined> = [];
    await webCall(answering(() => new Response(null, { status: 204 }), seen), "POST", "/web/accept", { json: { accept: "a1" } });
    const init = seen[0];
    expect(init?.credentials).toBe("same-origin");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("x-fleetd-web")).toBe("1");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.body).toBe('{"accept":"a1"}');
  });
});

describe("signInPath and teamHubId", () => {
  it("goes to a workspace's own company sign-in, and back where the person was", () => {
    expect(renewPath("t1", "/#/chat/devbox/c1")).toBe("/web/sign-in?return=%2F%23%2Fchat%2Fdevbox%2Fc1&company=t1");
    expect(renewPath("t1", "/")).toBe("/web/sign-in?company=t1");
  });

  it("Not now skips one workspace's company sign-in, and the next one due is still asked for", () => {
    const [a, b] = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
    const home = { id: "h", name: "Home", url: "https://home.fleetd.dev" };
    expect(nextDue({ teams: [], renew: [a, b] }, new Set())).toEqual({ team: a, others: true });
    expect(nextDue({ teams: [home], renew: [a, b] }, new Set(["a"]))).toEqual({ team: b, others: true });
    // The last way in is never skipped.
    expect(nextDue({ teams: [], renew: [a, b] }, new Set(["a"]))).toEqual({ team: b, others: false });
    expect(nextDue({ teams: [home], renew: [a, b] }, new Set(["a", "b"]))).toBeUndefined();
    expect(nextDue({ teams: [home] }, new Set())).toBeUndefined();
  });

  it("comes back to a path of this origin only", () => {
    expect(signInPath("/")).toBe("/web/sign-in");
    expect(signInPath("/#/project/devbox/p1")).toBe("/web/sign-in?return=%2F%23%2Fproject%2Fdevbox%2Fp1");
    expect(signInPath("//evil.example/x")).toBe("/web/sign-in");
    // The account whose session ended here, filled in on the sign-in page (the cloud passes it on as login_hint).
    expect(signInPath("/", false, "sam@example.com")).toBe("/web/sign-in?email=sam%40example.com");
    expect(signInPath("https://evil.example/")).toBe("/web/sign-in");
  });
});
