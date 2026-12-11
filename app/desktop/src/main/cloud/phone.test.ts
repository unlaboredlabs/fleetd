// Open on your phone's QR link from a cloud team, against the repo's stand-in (fleetd/test/fake-accounts.ts): this
// device's key mints a grant, shown as fleetd.sh's phone link the phone app reads back; a key the team doesn't know is
// refused in its words, and a cloud from before Open on your phone says so plainly.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAccounts } from "../../../../../fleetd/test/fake-accounts.ts";
import { IPC } from "../../shared/channels";
import { parseRequest } from "../../shared/ipc";
import { parsePhoneLink } from "../../shared/phoneLink";
import type { KeyedTeam } from "./invites";
import { phoneLink } from "./phone";

const NOW = Date.parse("2026-12-11T10:30:00.000Z");

describe("Open on your phone's link", () => {
  let fake: FakeAccounts;
  let url: string;
  beforeEach(async () => {
    fake = await new FakeAccounts().start();
    fake.now = () => NOW;
    url = await fake.team("acme", ["sam@acme.example"]);
  });
  afterEach(async () => {
    await fake.stop();
  });

  it("mints a grant with this device's key and shows it as the phone page's link, good for two minutes", async () => {
    const team: KeyedTeam = { origin: url, key: fake.keyFor("acme", "sam@acme.example"), name: "acme" };
    const out = await phoneLink(fetch, team);
    expect(out).toMatchObject({ ok: true, expiresAt: "2026-12-11T10:32:00.000Z" });
    if (!out.ok) return;
    expect(out.link).toMatch(/^https:\/\/fleetd\.sh\/phone#fp_[A-Za-z0-9_-]{43}$/u);
    expect(parsePhoneLink(out.link)).not.toBeNull();
  });

  it("refuses a key the team doesn't know, in the team's words", async () => {
    const out = await phoneLink(fetch, { origin: url, key: "fld_not_one", name: "acme" });
    expect(out).toMatchObject({ ok: false, failure: { code: "unauthorized" } });
  });

  it("says a cloud from before it can't do this yet, and reads no odd answer as a link", async () => {
    const team: KeyedTeam = { origin: "https://acme.fleetd.dev", key: "fld_k", name: "acme" };
    const old = await phoneLink(() => Promise.resolve(new Response(JSON.stringify({ code: "not_found", message: "Nothing is here." }), { status: 404 })), team);
    expect(old).toEqual({ ok: false, failure: { code: "not_found", message: "fleetd cloud can't do this yet.", fix: "Sign in on the phone instead." } });
    const odd = await phoneLink(() => Promise.resolve(new Response(JSON.stringify({ grant: "fp_short", expiresAt: "2026-12-11T10:32:00.000Z" }))), team);
    expect(odd).toMatchObject({ ok: false });
  });

  it("takes only a hub's id over IPC", () => {
    expect(parseRequest(IPC.cloudPhoneLink, ["hub"]).ok).toBe(true);
    expect(parseRequest(IPC.cloudPhoneLink, ["../hub"]).ok).toBe(false);
    expect(parseRequest(IPC.cloudPhoneLink, ["hub", "https://evil.example"]).ok).toBe(false);
  });
});
