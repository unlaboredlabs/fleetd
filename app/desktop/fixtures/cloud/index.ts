// fleetd cloud's Sign in, on a build that has it (src/main/cloud/fixture.ts reads each fixture's `cloud` section):
// the first screen's two ways in, the wait for the browser and how a sign-in fails; back from it, who signed in and
// an invitation asked about before anything connects; Connect a computer on a team paired with a code with
// no machine yet; the account's row in Settings, and its Delete account (`cloud-account-delete*`: what goes, a plan that
// stops, and the only owner of a team with others in it held back); People on a team, where owners and admins invite by email; and
// `cloud-admin`, the Hub group as a team's owner sees it, the hub's own controls (Updates, Restart hub, adding a machine
// over SSH, setup steps, creating a GitHub App) gone, as hub_info's leftOut says; and `cloud-github-*`, its GitHub step
// with fleetd's one App: to install, installed, the person's own GitHub to connect first, and a service without the
// App; and `cloud-billing-*`, Settings › Hub › Billing in each state (src/shared/billing.samples.ts): no plan, a plan
// with credits, a declined card, the cap reached, and the service not answering; and fleetd's computers not on yet for
// the team, beside a self-hosted hub, where no Billing shows at all; and `cloud-fleetd-*`, Hub › Machines once
// fleetd's computers are on for the team: with no machine of its own (they alone run its agents), with one (What runs
// where's Linux machine a pick between them), and on a cloud that doesn't answer the pick yet; `cloud-signin-*`,
// Workspace › Sign-in: Google required with two domains (one verified, joining on), and nothing set yet; and
// Workspace › Machines › Route browser traffic (`cloud-browser-*`): off, through an online machine, through an offline one, and through
// the workspace's own proxy; and spend limits: People with each person's spend and limit (Bob's reached), a bot's limit in its
// settings (`cloud-limits-bot`), and a member's own limit in Settings › Account (`cloud-people-member-limit`).
// Without a `cloud` section every other fixture is today's app.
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

const unpaired = (name: string, note: string, cloud: JsonObject): Fixture => {
  const f = new Fixture(`cloud-${name}`, note);
  f.state = { phase: "unpaired" };
  f.cloud = cloud;
  return f;
};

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
    unpaired("first-screen", "First launch on a build with fleetd cloud: Sign in, and Use your own workspace under it.", {}),
    unpaired("signed-in", "Back from the browser: who signed in, before anything connects.", {
      signIn: { arrival: { email: EMAIL, invitations: [] } },
    }),
    unpaired("invited", "Back from the browser with an invitation from someone else's workspace: asked before it connects.", {
      signIn: { arrival: { email: EMAIL, invitations: [{ name: "security", invitedBy: "eve@example.com", role: "admin" }] } },
    }),
    people(base("chat-empty"), "member", "A member of a cloud workspace: no People page, so no field and no invites.", bob),
  ],
});
