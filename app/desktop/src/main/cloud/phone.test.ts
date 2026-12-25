// Open on your phone's QR link from a cloud team, against the repo's stand-in (fleetd/test/fake-accounts.ts): this
// device's key mints a grant, which its other workspaces join with their own keys, shown as fleetd.sh's phone link the phone app reads back; a key the team doesn't know is
// refused in its words, and a cloud from before Open on your phone says so plainly.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAccounts } from "../../../../../fleetd/test/fake-accounts.ts";
import { IPC } from "../../shared/channels";
import { ACCOUNTS_HANDOFF_PATH, type AccountsHandoffOutput } from "../../shared/contracts";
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

  it("brings the account's other workspaces here along, each asked with its own key; one that can't come is left out", async () => {
    const team = async (name: string): Promise<KeyedTeam> => ({ origin: await fake.team(name, ["sam@acme.example"]), key: fake.keyFor(name, "sam@acme.example"), name });
    const others = [await team("tern"), await team("fern")];
    const refused: KeyedTeam = { ...(await team("gone")), key: "fld_revoked" };
    const down: KeyedTeam = { origin: "http://127.0.0.1:9", key: "k", name: "down" };
    const sent: { to: string; key: string | undefined }[] = [];
    const watched: typeof fetch = (input, init) => {
      sent.push({ to: new URL(input instanceof Request ? input.url : input).origin, key: (init?.headers as Record<string, string>)["authorization"] });
      return fetch(input, init);
    };
    const mine: KeyedTeam = { origin: url, key: fake.keyFor("acme", "sam@acme.example"), name: "acme" };
    const out = await phoneLink(watched, mine, [...others, refused, down]);
    if (!out.ok) throw new Error(out.failure.message);
    for (const t of [mine, ...others, refused, down]) expect(sent.filter((s) => s.key === `Bearer ${t.key}`).map((s) => s.to)).toEqual([t.origin]);
    const answer = await fetch(`${fake.url}${ACCOUNTS_HANDOFF_PATH}`, { method: "POST", body: JSON.stringify({ grant: parsePhoneLink(out.link), deviceName: "iPhone" }) });
    const got = (await answer.json()) as AccountsHandoffOutput;
    expect(got.teams.map((t) => t.name).sort()).toEqual(["acme", "fern", "tern"]);
    expect(got.picked).toBe("team_acme");
  });

  it("takes only a hub's id over IPC", () => {
    expect(parseRequest(IPC.cloudPhoneLink, ["hub"]).ok).toBe(true);
    expect(parseRequest(IPC.cloudPhoneLink, ["../hub"]).ok).toBe(false);
    expect(parseRequest(IPC.cloudPhoneLink, ["hub", "https://evil.example"]).ok).toBe(false);
  });
});
