import { afterEach, describe, expect, it } from "vitest";
import { closeSignInReturns, signInReturn } from "./signInReturn";

type Sent = { tool: string; input: Record<string, unknown> };

/** A workspace that answers oauth_finish with `output`, or refuses it. */
const hub = (sent: Sent[], answer: { ok: true; output: unknown } | { ok: false; error: { code: string; message: string } }) =>
  ((tool: string, input: unknown) => {
    sent.push({ tool, input: input as Record<string, unknown> });
    return Promise.resolve(answer);
  }) as Parameters<typeof signInReturn>[0];

const signedIn = { ok: true as const, output: { ok: true, title: "Signed in to docs", text: "Go back to fleetd. You can close this tab." } };

afterEach(closeSignInReturns);

describe("where a sign-in to a connected service ends", () => {
  it("names an address on 127.0.0.1, and tells the workspace what the browser brought there, once", async () => {
    const sent: Sent[] = [];
    const to = await signInReturn(hub(sent, signedIn));
    expect(to).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/[\w-]{22}$/u);
    const page = await fetch(`${to ?? ""}?state=st-1&code=c-1`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain("Signed in to docs");
    expect(sent).toEqual([{ tool: "oauth_finish", input: { returned: "?state=st-1&code=c-1" } }]);
    // The address was good once.
    expect((await fetch(`${to ?? ""}?state=st-1&code=c-1`).catch(() => ({ status: 0 }))).status).not.toBe(200);
    expect(sent.length).toBe(1);
  });

  it("keeps two sign-ins apart, each to its own workspace, and answers nothing else", async () => {
    const [one, two]: [Sent[], Sent[]] = [[], []];
    const first = (await signInReturn(hub(one, signedIn))) ?? "";
    const second = (await signInReturn(hub(two, { ok: false, error: { code: "forbidden", message: "Only the device that started this sign-in finishes it." } }))) ?? "";
    expect(new URL(first).port).toBe(new URL(second).port);
    expect(first).not.toBe(second);
    // Not a sign-in's address, or one with nothing from the service: nobody is told.
    for (const url of [`http://127.0.0.1:${new URL(first).port}/r/guess?state=st`, first, `${first}?code=c-1`]) {
      const stray = await fetch(url);
      expect(stray.status).toBe(404);
      expect(await stray.text()).toContain("Nothing here");
    }
    expect(await (await fetch(`${first}?state=st-1&code=c-1`, { method: "POST" })).text()).toContain("Nothing here");
    expect([one, two]).toEqual([[], []]);
    const refused = await fetch(`${second}?state=st-2&error=access_denied`);
    expect(await refused.text()).toContain("Only the device that started this sign-in finishes it.");
    expect(two).toEqual([{ tool: "oauth_finish", input: { returned: "?state=st-2&error=access_denied" } }]);
    expect(await (await fetch(`${first}?state=st-1&code=c-1`)).text()).toContain("Signed in to docs");
    expect(one.length).toBe(1);
  });

  it("stops waiting for a browser that never comes", async () => {
    const sent: Sent[] = [];
    const to = (await signInReturn(hub(sent, signedIn), 20)) ?? "";
    await new Promise((r) => setTimeout(r, 60));
    expect((await fetch(`${to}?state=st-1&code=c-1`).catch(() => ({ status: 0 }))).status).not.toBe(200);
    expect(sent).toEqual([]);
  });
});
