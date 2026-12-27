// A cloud workspace's sign-in calls against a stand-in for its address: what each sends with the device's key, the
// domain's page it opens in the browser, and the workspace's refusals in its own words. No WorkOS and no network.
import { describe, expect, it } from "vitest";
import type { KeyedTeam } from "./invites";
import { readSignin } from "../../shared/signin";
import { openSigninCompany, openSigninDomain, readTeamSignin, setTeamSignin } from "./signin";

const TEAM: KeyedTeam = { origin: "https://acme.fleetd.dev", key: "fk_device_key", name: "acme" };

const STATE = { require: "google", domainJoin: false, domains: [{ domain: "acme.com", state: "verified" }] };

type Sent = { method: string; url: string; auth: string | null; body: unknown };

const standIn = (answer: (s: Sent) => { status: number; body: unknown }) => {
  const sent: Sent[] = [];
  const fetch = (url: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    const s = { method: init.method ?? "GET", url, auth: headers.get("authorization"), body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined };
    sent.push(s);
    const { status, body } = answer(s);
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  };
  return { fetch, sent };
};

describe("a cloud workspace's sign-in", () => {
  it("reads it, and changes the method and the domain join", async () => {
    const { fetch, sent } = standIn((s) => ({ status: 200, body: s.method === "GET" ? STATE : { ...STATE, ...(s.body as object) } }));
    expect(await readTeamSignin(fetch, TEAM)).toEqual({ ok: true, signin: STATE });
    expect(await setTeamSignin(fetch, TEAM, { require: null, domainJoin: true })).toEqual({ ok: true, signin: { ...STATE, require: null, domainJoin: true } });
    expect(sent.map((s) => [s.method, s.url.replace(TEAM.origin, ""), s.auth, s.body])).toEqual([
      ["GET", "/accounts/v1/signin", "Bearer fk_device_key", undefined],
      ["POST", "/accounts/v1/signin", "Bearer fk_device_key", { require: null, domainJoin: true }],
    ]);
  });

  it("opens the domain's page only over https", async () => {
    const opened: string[] = [];
    const open = (url: string) => {
      opened.push(url);
      return Promise.resolve();
    };
    const good = standIn(() => ({ status: 200, body: { url: "https://setup.workos.com/portal/launch?secret=x" } }));
    expect(await openSigninDomain(good.fetch, TEAM, open)).toEqual({ ok: true });
    expect(good.sent.map((s) => [s.method, s.url.replace(TEAM.origin, ""), s.body])).toEqual([["POST", "/accounts/v1/signin/domain", {}]]);
    const plain = standIn(() => ({ status: 200, body: { url: "http://setup.example.com" } }));
    expect(await openSigninDomain(plain.fetch, TEAM, open)).toMatchObject({ ok: false });
    expect(opened).toEqual(["https://setup.workos.com/portal/launch?secret=x"]);
  });

  it("opens the company sign-in's page and its test, and passes on why not", async () => {
    const opened: string[] = [];
    const open = (url: string) => {
      opened.push(url);
      return Promise.resolve();
    };
    const good = standIn((s) => ({ status: 200, body: { url: `https://accounts.fleetd.dev${new URL(s.url).pathname}` } }));
    expect(await openSigninCompany(good.fetch, TEAM, "setup", open)).toEqual({ ok: true });
    expect(await openSigninCompany(good.fetch, TEAM, "test", open)).toEqual({ ok: true });
    expect(good.sent.map((s) => [s.method, s.url.replace(TEAM.origin, ""), s.body])).toEqual([
      ["POST", "/accounts/v1/signin/company", {}],
      ["POST", "/accounts/v1/signin/company/test", {}],
    ]);
    const off = standIn(() => ({ status: 403, body: { code: "company_signin_off", message: "It isn't switched on.", fix: "Write to support@fleetd.dev." } }));
    expect(await openSigninCompany(off.fetch, TEAM, "setup", open)).toEqual({ ok: false, failure: { code: "company_signin_off", message: "It isn't switched on.", fix: "Write to support@fleetd.dev." } });
    expect(opened).toHaveLength(2);
  });
});

describe("the company's part of the answer", () => {
  const company = { state: "connected", required: true, provider: "Okta", testedAt: "2026-12-27T10:00:00.000Z", webHours: 24, deviceDays: 7, outside: 2 };

  it("reads the requirement beside it, and the rest of the page without it", () => {
    const { required: _, ...rest } = company;
    expect(readSignin({ ...STATE, require: null, company })).toEqual({ ...STATE, require: "company", company: rest });
    expect(readSignin({ ...STATE, company: { state: "off", required: false } })).toEqual({
      ...STATE,
      company: { state: "off", provider: null, testedAt: null, webHours: 24, deviceDays: 7, outside: 0 },
    });
    // A state this app doesn't know, or none from an older cloud: the page as before it.
    expect(readSignin({ ...STATE, company: { state: "paused" } })).toEqual(STATE);
    expect(readSignin(STATE)).toEqual(STATE);
  });
});
