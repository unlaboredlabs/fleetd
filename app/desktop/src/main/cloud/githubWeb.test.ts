// Get started's two calls of a cloud team (fleetd-cloud's src/github/web.ts and its repo list), answered here by a
// stand-in fetch: the repositories as the team lists them, `none` while the App has no installation; GitHub in one
// trip, the page the team answers taken as is (https only), and `connected` when there was nothing to do.
import { describe, expect, it } from "vitest";
import { connectGithub } from "./github";
import type { KeyedTeam } from "./invites";

const team: KeyedTeam = { origin: "/t/sam", key: "", name: "sam" };

const answering = (status: number, body: unknown, seen: Array<{ url: string; init?: RequestInit }> = []) =>
  ((url: string, init?: RequestInit) => {
    seen.push({ url, ...(init === undefined ? {} : { init }) });
    return Promise.resolve(
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as typeof fetch;

describe("GitHub in one trip", () => {

  it("goes nowhere but https, and says connected when there was nothing to do", async () => {
    const went: string[] = [];
    expect((await connectGithub(answering(200, { url: "javascript:alert(1)" }), team, { back: "/" }, (u) => went.push(u))).ok).toBe(false);
    const done = await connectGithub(
      answering(409, {
        code: "already_connected",
        message: "Connected already.",
      }),
      team,
      { back: "/" },
      (u) => went.push(u),
    );
    expect(done).toEqual({
      ok: false,
      connected: true,
      failure: { code: "already_connected", message: "Connected already." },
    });
    expect(went).toEqual([]);
  });
});
