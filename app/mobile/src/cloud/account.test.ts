// Sign in to fleetd cloud against the repo's stand-in accounts service and WorkOS page (fleetd/test/fake-accounts.ts):
// the system's auth session is played by the fake's `authorize`, the round trip the person makes on the sign-in page.
// Back from it, the person is asked who signed in and about each invitation before anything pairs. Then sign-out, its
// revoke of this phone's own key on a hub that closes the link on it, and the first screen.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAccounts } from "../../../../fleetd/test/fake-accounts.ts";
import {
  afterSignIn,
  sameAccount,
  authorizeUrl,
  needsComputer,
  notBack,
  pkce,
  queryOf,
  revokeDropped,
  revokeOver,
  SIGN_OUT_RETRY_MS,
  SIGN_OUT_TRY_MS,
  signIn,
  signInAsking,
  signOutAll,
  type AfterSignInAsk,
  type AuthResult,
  type KeptHub,
  type SignInPorts,
} from "./account";
import { fakeHub } from "../hub/fake";
import { cloudConfig, type CloudConfig } from "./config";

const random = (n: number) => new Uint8Array(randomBytes(n));

let fake: FakeAccounts;
let config: CloudConfig;

beforeEach(async () => {
  fake = await new FakeAccounts().start();
  config = cloudConfig(fake.url, fake.clientId, true, fake.authorizeUrl)!;
});
afterEach(() => fake.stop());

/** The ports, the auth session the person signing in as `email` on the sign-in page; `answer` to play it otherwise. */
const ports = (email: string, answer?: (url: string) => AuthResult): SignInPorts & { opened: string[] } => {
  const opened: string[] = [];
  return {
    opened,
    config,
    local: true,
    fetch: (url, init) => fetch(url, init),
    authSession: (url, redirect) => {
      opened.push(url);
      expect(redirect).toBe("fleetd://signin/callback");
      return Promise.resolve(answer?.(url) ?? { type: "success", url: fake.authorize(url, email) });
    },
    random,
    deviceName: "Ada's iPhone",
  };
};

/** The person's answers after the page, and every question asked, in order. */
const answering = (join: (name: string) => boolean = () => false): AfterSignInAsk & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    invitation: (i) => {
      asked.push(`${i.invitedBy} invited you to ${i.name} as ${i.role}`);
      return Promise.resolve(join(i.name));
    },
  };
};

describe("Sign In", () => {
  it("one team: the page with PKCE, one call to the accounts service, and the team's key from its own /pair", async () => {
    const url = await fake.team("acme", ["ada@example.com"]);
    const p = ports("ada@example.com");
    const ask = answering();
    const out = await signInAsking(p, ask);
    // Nothing asks who signed in: the page named them.
    expect(ask.asked).toEqual([]);
    expect(out).toMatchObject({ ok: true, account: { email: "ada@example.com" } });
    if (!out.ok) return;
    expect(fake.sessions.has(out.account.sessionId)).toBe(true);
    expect(out.teams).toEqual([{ name: "acme", ok: true, hub: { hub: url, key: fake.keys[0]!.key, hubName: "acme", cloud: true } }]);
    expect(fake.keys).toMatchObject([{ team: "acme", deviceName: "Ada's iPhone" }]);
    // The verifier goes to the service alone, never in the page's address.
    const [sent] = fake.signIns;
    expect(sent).toMatchObject({ redirectUri: "fleetd://signin/callback", deviceName: "Ada's iPhone" });
    expect(p.opened[0]).not.toContain(sent!.codeVerifier);
    expect(p.opened[0]).toContain(`redirect_uri=${encodeURIComponent("fleetd://signin/callback")}`);
  });

  it("several teams: every one becomes a hub this phone keeps, beside a hub of the person's own", async () => {
    await fake.team("acme", ["ada@example.com"]);
    await fake.team("lab", ["ada@example.com"]);
    const out = await signInAsking(ports("ada@example.com"), answering());
    if (!out.ok) throw new Error("not signed in");
    expect(out.teams.map((t) => t.ok && t.hub.hubName)).toEqual(["acme", "lab"]);
    const own: KeptHub = { hub: "http://devbox:4790", key: "fld_own", hubName: "devbox" };
    const stale: KeptHub = { hub: "https://old.example", key: "fld_old", hubName: "old", cloud: true };
    expect(afterSignIn([own, stale], out.teams).hubs.map((h) => h.hubName)).toEqual(["devbox", "acme", "lab"]);
  });

  it("refuses an answer whose state isn't the one this app sent", async () => {
    await fake.team("acme", ["ada@example.com"]);
    const forged = (url: string): AuthResult => ({ type: "success", url: fake.authorize(url, "ada@example.com").replace(/state=[^&]+/u, "state=someone-else") });
    expect(await signIn(ports("ada@example.com", forged))).toMatchObject({ ok: false, failure: { code: "state" } });
    const none = (url: string): AuthResult => ({ type: "success", url: fake.authorize(url, "ada@example.com").replace(/[?&]state=[^&]+/u, "") });
    expect(await signIn(ports("ada@example.com", none))).toMatchObject({ ok: false, failure: { code: "state" } });
    expect(fake.signIns).toEqual([]);
    expect(fake.keys).toEqual([]);
  });

  it("an invitation pairs nothing until Join: asked after who signed in, Not Now leaves it for the next sign-in", async () => {
    await fake.team("ada", ["ada@example.com"]);
    await fake.team("acme", ["eve@other.example"]);
    fake.invite("acme", "ada@example.com", "eve@other.example", "admin");
    const later = answering();
    const out = await signInAsking(ports("ada@example.com"), later);
    expect(later.asked).toEqual(["eve@other.example invited you to acme as admin"]);
    expect(out).toMatchObject({ ok: true, teams: [{ name: "ada", ok: true }] });
    expect(fake.keys.map((k) => k.team)).toEqual(["ada"]);
    expect(fake.accepted).toEqual([]);
    const join = answering((name) => name === "acme");
    const again = await signInAsking(ports("ada@example.com"), join);
    expect(again).toMatchObject({ ok: true, teams: [{ name: "ada", ok: true }, { name: "acme", ok: true }] });
    expect(fake.accepted).toEqual(["acme ada@example.com"]);
    expect(fake.keys.map((k) => k.team)).toEqual(["ada", "ada", "acme"]);
    // Someone else's fresh team, joined by invitation (the service's made: false): its chats list never says to connect a
    // computer to it.
    if (!again.ok) throw new Error("not signed in");
    const [own, joined] = again.teams.map((t) => (t.ok ? t.hub : null));
    if (own === null || own === undefined || joined === null || joined === undefined) throw new Error("both teams should have paired");
    expect([own.invited, joined.invited]).toEqual([undefined, true]);
    const empty = { projects: {}, machines: [] };
    expect(needsComputer(own, empty)).toBe(true);
    expect(needsComputer(joined, empty)).toBe(false);
    // Its hub saying they own it changes nothing; a team marked cloud with no sign-in's word (one paired with a code), only
    // its owner is told to connect one: a member sees No Chats Yet.
    expect(needsComputer(own, { ...empty, meRole: "owner" })).toBe(true);
    const coded = { hub: "https://acme.fleetd.dev", key: "fld_code", hubName: "acme", cloud: true as const };
    expect(needsComputer(coded, { ...empty, meRole: "member" })).toBe(false);
    expect(needsComputer(coded, { ...empty, meRole: "admin" })).toBe(false);
    expect(needsComputer(coded, { ...empty, meRole: "owner" })).toBe(true);
    // A later sign-in brings it among the person's teams, and the service still says they didn't make it.
    const third = await signInAsking(ports("ada@example.com"), answering());
    expect(third.ok && third.teams.map((t) => t.ok && [t.name, t.hub.invited])).toEqual([["ada", undefined], ["acme", true]]);
  });

  it("revokes each key a sign-in replaces and an earlier account's teams, and a hub that can't be told doesn't stop it", async () => {
    await fake.team("acme", ["ada@example.com"]);
    const out = await signInAsking(ports("ada@example.com"), answering());
    if (!out.ok) throw new Error("not signed in");
    const own: KeptHub = { hub: "http://devbox:4790", key: "fld_own", hubName: "devbox" };
    const acme = out.teams[0]?.ok === true ? out.teams[0].hub : null;
    if (acme === null) throw new Error("no team");
    const replaced: KeptHub = { ...acme, key: "fld_before" };
    const other: KeptHub = { hub: "https://kim.fleetd.dev", key: "fld_kim", hubName: "kim", cloud: true };
    const { hubs, dropped } = afterSignIn([own, replaced, other], out.teams);
    expect(hubs.map((h) => h.key)).toEqual(["fld_own", acme.key]);
    expect(dropped.map((h) => h.key)).toEqual(["fld_before", "fld_kim"]);
    const revoked: string[] = [];
    const unreached = await revokeDropped((h) => (revoked.push(h.key), h.hubName === "kim" ? Promise.reject(new Error("offline")) : Promise.resolve(true)), dropped);
    expect(revoked).toEqual(["fld_before", "fld_kim"]);
    expect(unreached).toEqual(["kim"]);
  });

  it("keeps the page's link to WorkOS's authorize query, the verifier's S256 challenge among them, never AuthKit's", () => {
    const { verifier, challenge } = pkce(random);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const q = queryOf(authorizeUrl(config, { challenge, state: "st" }));
    expect(Object.fromEntries(q)).toEqual({
      client_id: "client_fake",
      redirect_uri: "fleetd://signin/callback",
      response_type: "code",
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
  });
});

describe("Sign Out", () => {
  const team = (name: string): KeptHub => ({ hub: `https://${name}.fleetd.dev`, key: `fld_${name}`, hubName: name, cloud: true });
  const own: KeptHub = { hub: "http://devbox:4790", key: "fld_own", hubName: "devbox" };

  it("revokes the key on every team kept, not only the one shown, then ends the session; the own hub stays", async () => {
    const out = await signInAsking(ports("new@example.com"), answering());
    if (!out.ok) throw new Error("not signed in");
    const revoked: string[] = [];
    const left = signOutAll(
      { config, fetch: (url, init) => fetch(url, init), revoke: (h) => (revoked.push(h.hubName), Promise.resolve(h.hubName !== "lab")), wait: () => Promise.resolve() },
      out.account,
      [own, team("acme"), team("lab")],
    );
    expect(left.hubs).toEqual([own]);
    expect(await left.cleanup).toEqual({ kept: ["lab"] });
    // lab refused each of its three tries; acme's first did.
    expect(revoked.sort()).toEqual(["acme", "lab", "lab", "lab"]);
    expect(fake.ended).toEqual([out.account.sessionId]);
  });

  it("tries each hub and the session's end again, then gives up on what still doesn't answer", async () => {
    const out = await signInAsking(ports("new@example.com"), answering());
    if (!out.ok) throw new Error("not signed in");
    const paused: number[] = [];
    let acme = 0;
    let calls = 0;
    const left = signOutAll(
      {
        config,
        // The first try at the session's end doesn't get through; the second does.
        fetch: (url, init) => (++calls === 1 ? Promise.reject(new Error("offline")) : fetch(url, init)),
        revoke: (h) => (h.hubName === "acme" ? Promise.resolve(++acme === 3) : Promise.reject(new Error("unreachable"))),
        wait: (ms) => (paused.push(ms), Promise.resolve()),
      },
      out.account,
      [team("acme"), team("lab")],
    );
    expect(await left.cleanup).toEqual({ kept: ["lab"] });
    expect(acme).toBe(3);
    expect(fake.ended).toEqual([out.account.sessionId]);
    // acme's two pauses, lab's two, the session's one: three tries at the most, never a fourth.
    expect(SIGN_OUT_RETRY_MS).toEqual([1_000, 4_000]);
    expect(paused.sort((a, b) => a - b)).toEqual([1_000, 1_000, 1_000, 4_000, 4_000]);
  });

  it("bounds a revoke's try: a hub that takes the link but never answers is unreached after SIGN_OUT_TRY_MS", async () => {
    vi.useFakeTimers();
    try {
      const hub = fakeHub();
      let settled: boolean | undefined;
      void revokeOver({ hub: "https://acme.fleetd.dev", key: "fld_abcdefxyz", transport: hub.transport }, SIGN_OUT_TRY_MS).then((v) => (settled = v));
      hub.ready();
      await vi.advanceTimersByTimeAsync(SIGN_OUT_TRY_MS - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(false);
      // No push registration is removed: a revoked key gets none, and a late remove could take a new sign-in's.
      const tools = hub.sentOf("call").map((c) => (c as { tool: string }).tool);
      expect(tools).toContain("people_list");
      expect(tools).not.toContain("push_device_remove");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a hub that closes the link on the key it just revoked as revoked, not as unreached", async () => {
    vi.useFakeTimers();
    try {
      const hub = fakeHub();
      const done = revokeOver({ hub: "https://acme.fleetd.dev", key: "fld_abcdefxyz", transport: hub.transport });
      hub.ready();
      await vi.advanceTimersByTimeAsync(0);
      const key = (keyId: string, prefix: string) => ({ keyId, prefix, kind: "human", name: keyId, grants: [], createdAt: "2026-10-28T10:00:00Z", person: { personId: "pr_ada", name: "Ada" } });
      hub.answer("people_list", { me: "pr_ada", people: [], invites: [], devices: [key("k1", "fld_qqqqqq"), key("k2", "fld_abcdef")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(hub.sentOf("call").at(-1)).toMatchObject({ tool: "device_revoke", input: { keyId: "k2" } });
      // As a hub does: no answer, the link closed as unauthorized.
      hub.link.close(4401, "key revoked");
      expect(await done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a team paired with a code", () => {
  // As qa-sweep's Pair a phone pairs it: the team's own address and a key, nothing of the account.
  const paired: KeptHub = { hub: "https://qa-sweep.fleetd.dev", key: "fld_code", hubName: "qa-sweep" };
  const own: KeptHub = { hub: "http://devbox:4790", key: "fld_own", hubName: "devbox" };

  it("stays out of the account's teams: a sign-in or sign-out never drops its key", async () => {
    const left = signOutAll({ config: null, fetch: () => Promise.reject(new Error("no call")), revoke: () => Promise.reject(new Error("not revoked")) }, null, [own, paired]);
    expect(left.hubs).toEqual([own, paired]);
    expect(await left.cleanup).toEqual({ kept: [] });
    expect(afterSignIn([own, paired], []).dropped).toEqual([]);
  });
});

describe("signing in again to one workspace, as a company's own sign-in does", () => {
  const cloud = (name: string, key: string): KeptHub => ({ hub: `https://${name}.fleetd.dev`, key, hubName: name, cloud: true });
  const own: KeptHub = { hub: "http://devbox:4790", key: "fld_own", hubName: "devbox" };
  const kept = [own, cloud("acme", "fld_ended"), cloud("home", "fld_home")];
  const again = [{ ok: true as const, name: "acme", hub: cloud("acme", "fld_new") }];

  it("keeps the same account's other workspaces and puts the new key in", () => {
    const { hubs, dropped, fresh } = afterSignIn(kept, again, true);
    expect(hubs).toEqual([own, cloud("home", "fld_home"), cloud("acme", "fld_new")]);
    expect(fresh).toBe(false);
    expect(dropped).toEqual([cloud("acme", "fld_ended")]);
  });

  it("still lets go of another account's workspaces, and of what the phone kept of its chats and unsent messages", () => {
    expect(afterSignIn(kept, again)).toMatchObject({ hubs: [own, cloud("acme", "fld_new")], fresh: true });
    expect(sameAccount({ email: "Ada@acme.com", sessionId: "s" }, { email: "ada@acme.com", sessionId: "none" })).toBe(true);
    expect(sameAccount({ email: "ada@acme.com", sessionId: "s" }, { email: "bob@acme.com", sessionId: "s" })).toBe(false);
    expect(sameAccount(null, { email: "ada@acme.com", sessionId: "s" })).toBe(false);
  });
});

describe("Sign In to Acme Again", () => {
  const acme = { hub: "https://acme.fleetd.dev", hubName: "acme" };
  const home = { ok: true as const, name: "home", hub: { hub: "https://home.fleetd.dev", key: "fld_home", hubName: "home", cloud: true as const } };

  it("says when the sign-in brought other workspaces and not that one, or why that one didn't connect", () => {
    expect(notBack(acme, [home])).toMatchObject({ message: "You're Not Signed In to acme", fix: expect.stringContaining("company's sign-in") as string });
    const failure = { code: "", message: "acme couldn't be reached." };
    expect(notBack(acme, [home, { ok: false, name: "acme", failure }])).toBe(failure);
    expect(notBack(acme, [home, { ok: true, name: "acme", hub: { ...home.hub, ...acme } }])).toBeNull();
  });
});

describe("the build's values", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes only an https origin, and http on 127.0.0.1 in a development build", () => {
    expect(cloudConfig("http://accounts.fleetd.dev", "c", false)).toBeNull();
    expect(cloudConfig("https://accounts.fleetd.dev/v1", "c", false)).toBeNull();
    expect(cloudConfig("https://user@accounts.fleetd.dev", "c", false)).toBeNull();
    expect(cloudConfig("http://127.0.0.1:4100", "c", false)).toBeNull();
    expect(cloudConfig("http://127.0.0.1:4100", "c", true)?.accountsUrl).toBe("http://127.0.0.1:4100");
    // The sign-in page is the accounts service's own, never WorkOS's hosted one.
    expect(cloudConfig("https://accounts.fleetd.dev/", "c", false)?.authorizeUrl).toBe("https://accounts.fleetd.dev/sign-in");
  });
});
