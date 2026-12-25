// Open on your phone, on a fleetd cloud team: the team mints a one-time grant for this person (POST
// ACCOUNTS_PHONE_PATH with this device's key, or on the web its session), good once for two minutes, and the app shows
// its link (shared/phoneLink.ts) as a QR code the phone app signs in with. Each other workspace of the account's here
// then joins the grant with this device's key there, so the phone gets every workspace this app has and no other. The web
// app's session holds them all already. Never kept, never logged.
import { z } from "zod";
import type { PhoneLinkOutcome } from "../../shared/cloud";
import { ACCOUNTS_PHONE_PATH } from "../../shared/contracts";
import { phoneLink as linkOf } from "../../shared/phoneLink";
import type { Fetch } from "../pairing/hubHttp";
import { call, odd, type KeyedTeam } from "./invites";

const Minted = z.object({ grant: z.string().regex(/^fp_[A-Za-z0-9_-]{43}$/u), expiresAt: z.string().min(1).max(40) });

/** The longest the code waits for the other workspaces: one out of reach is left out of it. */
const JOIN_WAIT_MS = 5_000;

export const phoneLink = async (fetch: Fetch, team: KeyedTeam, others: readonly KeyedTeam[] = []): Promise<PhoneLinkOutcome> => {
  const answer = await call(fetch, team, "POST", ACCOUNTS_PHONE_PATH, {});
  // A cloud from before Open on your phone has no such call.
  if (!answer.ok) return answer.status === 404 ? { ok: false, failure: { code: "not_found", message: "fleetd cloud can't do this yet.", fix: "Sign in on the phone instead." } } : { ok: false, failure: answer.failure };
  const got = Minted.safeParse(answer.body);
  if (!got.success || Number.isNaN(Date.parse(got.data.expiresAt))) return odd(team);
  const joins = Promise.all(others.map((other) => call(fetch, other, "POST", ACCOUNTS_PHONE_PATH, { grant: got.data.grant })));
  await Promise.race([joins, new Promise((done) => setTimeout(done, JOIN_WAIT_MS))]);
  return { ok: true, link: linkOf(got.data.grant), expiresAt: got.data.expiresAt };
};
