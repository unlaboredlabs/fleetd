import { afterEach, describe, expect, it } from "vitest";
import { closeSignInReturns, signInReturn, signInStart } from "./signInReturn";

type Sent = { tool: string; input: Record<string, unknown> };

/** A workspace that answers oauth_finish with `output`, or refuses it. */
const hub = (sent: Sent[], answer: { ok: true; output: unknown } | { ok: false; error: { code: string; message: string } }) =>
  ((tool: string, input: unknown) => {
    sent.push({ tool, input: input as Record<string, unknown> });
    return Promise.resolve(answer);
  }) as Parameters<typeof signInReturn>[0];

const signedIn = { ok: true as const, output: { ok: true, title: "Signed in to docs", text: "Go back to fleetd. You can close this tab." } };
const SERVICE = "https://service.example/authorize?client_id=c";
const ANOTHER = "This sign-in was started in another browser. Start it again from fleetd.";

/** A browser: it keeps the cookies it is given, each for its path, and sends them back there. */
const browser = () => {
  const jar: { path: string; pair: string }[] = [];
  const get = (url: string) => {
    const cookie = jar.filter((c) => new URL(url).pathname.startsWith(c.path)).map((c) => c.pair).join("; ");
    return fetch(url, { redirect: "manual", headers: cookie === "" ? {} : { cookie } });
  };
  return {
    get,
    /** Opens what the app opens: where it is sent on to. */
    open: async (start: string) => {
      const res = await get(start);
      const set = res.headers.get("set-cookie");
      if (set !== null) {
        expect(set).toMatch(/; HttpOnly; SameSite=Lax$/u);
        jar.push({ path: /; Path=([^;]+)/u.exec(set)?.[1] ?? "/", pair: set.split(";")[0] ?? "" });
      }
      return res.status === 302 ? res.headers.get("location") : null;
    },
  };
};

afterEach(closeSignInReturns);

describe("where a sign-in to a connected service ends", () => {
  it("names an address on 127.0.0.1, and tells the workspace what the browser it opened brought there, once", async () => {
    const sent: Sent[] = [];
    const to = (await signInReturn(hub(sent, signedIn))) ?? "";
    expect(to).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/[\w-]{22}$/u);
    const start = signInStart(to, SERVICE) ?? "";
    expect(start).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[\w-]{22}$/u);
    const mine = browser();
    expect(await mine.open(start)).toBe(SERVICE);
    // The address it opened through was good once.
    expect(await browser().open(start)).toBeNull();
    const page = await mine.get(`${to}?state=st-1&code=c-1`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("Signed in to docs");
    expect(sent).toEqual([{ tool: "oauth_finish", input: { returned: "?state=st-1&code=c-1" } }]);
    // So was the one it ended on.
    expect((await mine.get(`${to}?state=st-1&code=c-1`).catch(() => ({ status: 0 }))).status).not.toBe(200);
    expect(sent.length).toBe(1);
    expect(signInStart(to, SERVICE)).toBeNull();
  });

  it("finishes nothing for another browser on this computer, and still does for the one it opened", async () => {
    const sent: Sent[] = [];
    const to = (await signInReturn(hub(sent, signedIn))) ?? "";
    const mine = browser();
    await mine.open(signInStart(to, SERVICE) ?? "");
    const theirs = await browser().get(`${to}?state=st-1&code=c-9`);
    expect(theirs.status).toBe(403);
    expect(await theirs.text()).toContain(ANOTHER);
    expect(sent).toEqual([]);
    expect(await (await mine.get(`${to}?state=st-1&code=c-1`)).text()).toContain("Signed in to docs");
    expect(sent).toEqual([{ tool: "oauth_finish", input: { returned: "?state=st-1&code=c-1" } }]);
  });

  it("keeps two sign-ins apart, each with its own browser's mark and workspace, and answers nothing else", async () => {
    const [one, two]: [Sent[], Sent[]] = [[], []];
    const first = (await signInReturn(hub(one, signedIn))) ?? "";
    const second = (await signInReturn(hub(two, { ok: false, error: { code: "forbidden", message: "Only the device that started this sign-in finishes it." } }))) ?? "";
    expect(new URL(first).port).toBe(new URL(second).port);
    expect(first).not.toBe(second);
    // One browser for both, as a person has; and one that opened only the second.
    const mine = browser();
    await mine.open(signInStart(first, SERVICE) ?? "");
    await mine.open(signInStart(second, SERVICE) ?? "");
    const other = browser();
    await other.open(signInStart(second, SERVICE) ?? "");
    expect(await (await other.get(`${first}?state=st-1&code=c-1`)).text()).toContain(ANOTHER);
    // Not a sign-in's address, or one with nothing from the service: nobody is told.
    for (const url of [`http://127.0.0.1:${new URL(first).port}/r/guess?state=st`, first, `${first}?code=c-1`]) {
      const stray = await mine.get(url);
      expect(stray.status).toBe(404);
      expect(await stray.text()).toContain("Nothing here");
    }
    expect(await (await fetch(`${first}?state=st-1&code=c-1`, { method: "POST" })).text()).toContain("Nothing here");
    expect([one, two]).toEqual([[], []]);
    const refused = await mine.get(`${second}?state=st-2&error=access_denied`);
    expect(await refused.text()).toContain("Only the device that started this sign-in finishes it.");
    expect(two).toEqual([{ tool: "oauth_finish", input: { returned: "?state=st-2&error=access_denied" } }]);
    expect(await (await mine.get(`${first}?state=st-1&code=c-1`)).text()).toContain("Signed in to docs");
    expect(one.length).toBe(1);
  });

  it("stops waiting for a browser that never comes", async () => {
    const sent: Sent[] = [];
    const to = (await signInReturn(hub(sent, signedIn), 500)) ?? "";
    const mine = browser();
    await mine.open(signInStart(to, SERVICE) ?? "");
    await new Promise((r) => setTimeout(r, 700));
    expect((await mine.get(`${to}?state=st-1&code=c-1`).catch(() => ({ status: 0 }))).status).not.toBe(200);
    expect(sent).toEqual([]);
  });
});
