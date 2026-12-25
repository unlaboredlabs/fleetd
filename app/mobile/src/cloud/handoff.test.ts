// Open on your phone against the stand-in accounts service (fleetd/test/fake-accounts.ts): the QR code's link read,
// the grant traded once for the workspace it was shown in, paired as a device of this phone's own, with no page and no
// session; a used or run-out code says so in the service's words.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAccounts } from "../../../../fleetd/test/fake-accounts.ts";
import { appPhoneLink, isPhoneLink, parsePhoneLink, phoneLink, readHandoff } from "../desktop";
import { type SignInPorts } from "./account";
import { cloudConfig, type CloudConfig } from "./config";
import { handoffSignIn } from "./handoff";

let fake: FakeAccounts;
let config: CloudConfig;

beforeEach(async () => {
  fake = await new FakeAccounts().start();
  config = cloudConfig(fake.url, fake.clientId, true, fake.authorizeUrl)!;
});
afterEach(() => fake.stop());

const opened: string[] = [];
const ports = (): SignInPorts => ({
  config,
  local: true,
  fetch: (url, init) => fetch(url, init),
  authSession: (url) => {
    opened.push(url);
    return Promise.resolve({ type: "cancel" });
  },
  random: (n) => new Uint8Array(randomBytes(n)),
  deviceName: "Ada's iPhone",
});

describe("Open on your phone", () => {
  it("signs in to the workspace the code was shown in, as a device of its own, with no page and no session", async () => {
    await fake.team("other", ["ada@example.com"]);
    const url = await fake.team("acme", ["ada@example.com"]);
    const out = await handoffSignIn(ports(), fake.phoneGrant("acme", "ada@example.com"));
    expect(out).toMatchObject({ ok: true, account: { email: "ada@example.com", sessionId: "" }, picked: url });
    if (!out.ok) return;
    expect(out.teams).toEqual([{ name: "acme", ok: true, hub: { hub: url, key: fake.keys[0]!.key, hubName: "acme", cloud: true } }]);
    expect(fake.keys).toMatchObject([{ team: "acme", deviceName: "Ada's iPhone", email: "ada@example.com" }]);
    expect(fake.handoffs).toMatchObject([{ deviceName: "Ada's iPhone" }]);
    expect(opened).toEqual([]);
    expect(fake.sessions.size).toBe(0);
  });

  it("brings every workspace the computer had in the code, and opens the one it was shown in", async () => {
    const other = await fake.team("other", ["ada@example.com"]);
    const url = await fake.team("acme", ["ada@example.com"]);
    const out = await handoffSignIn(ports(), fake.phoneGrant("acme", "ada@example.com", ["other"]));
    expect(out).toMatchObject({ ok: true, picked: url });
    if (!out.ok) return;
    expect(out.teams.map((t) => t.ok && t.hub.hub).sort()).toEqual([other, url].sort());
    expect(fake.keys.map((k) => k.team).sort()).toEqual(["acme", "other"]);
  });

  it("a used or expired code is refused and pairs no additional device", async () => {
    await fake.team("acme", ["ada@example.com"]);
    const grant = fake.phoneGrant("acme", "ada@example.com");
    expect((await handoffSignIn(ports(), grant)).ok).toBe(true);
    expect(await handoffSignIn(ports(), grant)).toMatchObject({ ok: false, failure: { code: "handoff_refused" } });
    const late = fake.phoneGrant("acme", "ada@example.com");
    const now = Date.now();
    fake.now = () => now + 2 * 60_000 + 1;
    expect(await handoffSignIn(ports(), late)).toMatchObject({ ok: false, failure: { code: "handoff_refused" } });
    expect(fake.keys).toHaveLength(1);
  });
});

describe("the QR code's link", () => {
  const grant = `fp_${randomBytes(32).toString("base64url")}`;

  it("reads the page's link and the app's, and nothing else", () => {
    expect(phoneLink(grant)).toBe(`https://fleetd.sh/phone#${grant}`);
    expect(parsePhoneLink(phoneLink(grant))).toBe(grant);
    expect(parsePhoneLink(` ${appPhoneLink(grant)} `)).toBe(grant);
    expect(parsePhoneLink(`https://fleetd.sh/phone/#${grant}`)).toBe(grant);
    // Another site, a grant cut short, a query instead of the fragment.
    for (const not of [`https://evil.example/phone#${grant}`, `https://fleetd.sh/phone#${grant.slice(0, -1)}`, `https://fleetd.sh/phone?${grant}`, "fleetd://pair?hub=https%3A%2F%2Fa.example&code=ABCD-2345"]) {
      expect(parsePhoneLink(not)).toBeNull();
    }
    expect(isPhoneLink(`https://fleetd.sh/phone#${grant.slice(0, -1)}`)).toBe(true);
    expect(isPhoneLink("fleetd://pair?hub=x&code=y")).toBe(false);
  });

  it("reads the answer as a sign-in with no session, the pick only when it's one of the teams", () => {
    const team = { id: "t1", name: "acme", url: "https://acme.fleetd.dev", pairingCode: "ABCD-2345" };
    expect(readHandoff({ email: "ada@example.com", teams: [team], picked: "t1" })).toEqual({ email: "ada@example.com", sessionId: "", teams: [team], invitations: [], picked: "t1" });
    expect(readHandoff({ email: "ada@example.com", teams: [team], picked: "t2" })).not.toHaveProperty("picked");
    expect(readHandoff({ email: "ada@example.com", teams: [] })).toBeNull();
    expect(readHandoff({ email: "ada@example.com", teams: [{ ...team, pairingCode: "nope" }] })).toBeNull();
  });
});
