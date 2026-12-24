import { answerHub, bob } from "../admin/index.ts";
import { Fixture, PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { type JsonObject } from "../kit/json.ts";

const TEAM = "https://acme.fleetd.dev";

/** What fleetd cloud's hub_info leaves out: the tools of its port map's `left out:` rows. */
export const LEFT_OUT = [
  "hub_update",
  "hub_update_settings",
  "hub_update_status",
  "hub_restart",
  "doctor_list",
  "doctor_fix",
  "setup_list",
  "setup_test",
  "machine_add_plan",
  "machine_add",
  "machine_add_status",
  "machine_hosts",
  "github_app_manifest",
  "github_app_create",
];
const EMAIL = "sam@example.com";

/** Two invites by email waiting on the team: Kai's as a member, Lee's as an admin, newest first. */
const INVITES: JsonObject[] = [
  { inviteId: "inv_2b7c90d1e4", email: "lee@example.com", role: "admin", createdAt: "2026-10-18T15:40:00.000Z", expiresAt: "2026-10-25T15:40:00.000Z" },
  { inviteId: "inv_0a91f3c2b8", email: "kai@example.com", role: "member", createdAt: "2026-10-14T09:10:00.000Z", expiresAt: "2026-10-21T09:10:00.000Z" },
];

/** Settings › Hub › People on the team acme, as `me`, with its invites by email. */
const people = (base: Fixture, name: string, note: string, me: JsonObject, cloud: JsonObject = {}): Fixture => {
  const f = answerHub(Fixture.from(base, `cloud-people-${name}`, note), me, me !== bob);
  f.state = { phase: "live", hub: TEAM, protocol: PROTOCOL };
  f.label = "acme";
  f.cloud = { email: EMAIL, hub: true, invites: INVITES, ...cloud };
  return f;
};

export default defineGroup({
  fixtures: (base) => [
    people(base("chat-empty"), "member", "A member of a cloud workspace: People to read only, so no field and no invites.", bob),
  ],
});
