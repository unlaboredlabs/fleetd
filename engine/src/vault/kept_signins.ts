// Each person's own sign-in with a model provider, kept for the team's agents on fleetd's computers
// (`hosted_model_signins`): the provider's own sign-in file (Google's: agy's), sealed under the team's `seal` key, one
// per account and provider. The provider's program on such a computer reads a Google sign-in. The service renews a
// ChatGPT sign-in; the computer never needs its refresh token. The record for the tools (src/vault/model_accounts.ts)
// is written with it, in the same transaction, so a sign-in and what Settings shows of it never part.
//
// A computer's program may refresh the copy it was given: it is kept again only while the person's row still holds that
// copy (`refreshed`, by its fingerprint), so a computer from before a new sign-in never writes its old one over it, and
// a refresh goes back to that person's row alone.
import { reconnected } from "../tasks/usage/usage.ts";
import { createHash } from "node:crypto";
import type { ModelProvider, ModelSubscription } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { accountOf, isSignin } from "fleetd/box/codex";
import { isSignin as isGrokSignin, RENEW_BEFORE_MS, signinAccess, signinExpiresAt, signinIdentity, signinSecrets } from "fleetd/box/grok";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_MODEL_SIGNIN_RENEW } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { acquireLease, addJob, eventsFirst, releaseLease, type Service, type Tx } from "../area.ts";
import { machineLink } from "../link/rows.ts";
import { forgetSecret } from "./claude_accounts.ts";
import { byMachine, putSubscription, removeSubscription, signinSecret, subscription } from "./model_accounts.ts";
import { computerUp } from "../plugs/sign_in.ts";
import { signinsChanged } from "../tasks/signed_out.ts";
import { open, seal } from "./team_keys.ts";

export type Kept = { file: Uint8Array; fingerprint: string; plan: string | null };

export const fingerprint = (file: Uint8Array) => createHash("sha256").update(file).digest("hex");

/** What a node tells one sign-in from another by (fleetd's node/actions/model_signin.ts `signinFingerprint`): its
 * refresh token's. agy keeps it across the access tokens it refreshes; OpenAI issues a new one at each renewal, so a
 * renewed ChatGPT sign-in is a new one the other machines are brought. None for a file that isn't the provider's.
 * Where the sign-in is held (`sealedOn`) is recorded with it, so a machine of the team's that answers it holds this one. */
export function signinPrint(file: Uint8Array, provider: ModelProvider = "google"): string | undefined {
  const text = Buffer.from(file).toString("utf8");
  if (provider === "xai") return isGrokSignin(text) ? fingerprintOf(signinIdentity(signinAccess(text))) : undefined;
  if (provider === "openai") {
    if (!isSignin(text) || accountOf(text) === undefined) return undefined;
    const refresh = (JSON.parse(text) as { refresh_token?: unknown }).refresh_token;
    return typeof refresh === "string" && refresh ? fingerprintOf(refresh) : undefined;
  }
  try {
    const refresh = (JSON.parse(text) as { token?: { refresh_token?: unknown } }).token?.refresh_token;
    return typeof refresh === "string" && refresh ? fingerprintOf(refresh) : undefined;
  } catch {
    return undefined;
  }
}

/** The person's sign-in as kept, opened; none when they have none (or the team's key no longer opens it). */
export async function read(service: Service, team: string, provider: ModelProvider, person: string): Promise<Kept | undefined> {
  return service.db.transaction(team, async (tx) => {
    const [row] = await tx<{ sealed: Uint8Array; fingerprint: string; plan: string | null }[]>`
      select sealed, fingerprint, plan from hosted_model_signins where provider = ${provider} and person_id = ${person}`;
    const file = row && (await open({ tx, service }, row.sealed));
    return file && row ? { file, fingerprint: row.fingerprint, plan: row.plan } : undefined;
  });
}

/** The plan the person's sign-in was kept with; none while they have none. */
export async function planOf(tx: Tx, provider: ModelProvider, person: string): Promise<string | undefined> {
  const [row] = await tx<{ plan: string | null }[]>`select plan from hosted_model_signins where provider = ${provider} and person_id = ${person}`;
  return row ? (row.plan ?? provider) : undefined;
}

/** A new sign-in of the person's kept, with its record: their work on fleetd's computers runs on it from now on. It
 * replaces the one before everywhere, as on the hub: the team's machines holding another forget theirs before it
 * returns, and get this one from the spread that follows (src/vault/secret_spread.ts). */
export async function keep(service: Service, team: string, provider: ModelProvider, person: string, file: Uint8Array, plan: string, attempt?: string): Promise<string> {
  const print = fingerprint(file);
  const node = signinPrint(file, provider) ?? print;
  const now = service.clock.now();
  const others = await service.db.transaction(team, async (tx) => {
    await eventsFirst(tx);
    if (attempt && !(await tx`select 1 from model_signin_on where provider = ${provider} and account = ${person} and attempt = ${attempt} for update`).length) {
      throw new Error("This sign-in has been replaced. Start it again.");
    }
    const sealed = await seal({ tx, service }, file);
    await tx`insert into hosted_model_signins (provider, person_id, sealed, fingerprint, plan, set_ms) values (${provider}, ${person}, ${sealed}, ${print}, ${plan}, ${now})
      on conflict (team_id, provider, person_id) do update set sealed = excluded.sealed, fingerprint = excluded.fingerprint, plan = excluded.plan, set_ms = excluded.set_ms, renewing = null`;
    const prior = await subscription(tx, provider, person, true);
    const before = prior?.sealedOn ?? [];
    const unchanged = prior && before.some(seal => seal.fingerprint === node);
    // A different refresh token is a new grant; a claim on a lost response for the old grant
    // must not delay it. Any late answer is fenced by the old fingerprint.
    if (provider === "openai" && !before.some((s) => s.fingerprint === node)) await tx`delete from leases where name = ${renewalLease(person)}`;
    // Machines holding this very sign-in keep it; the others forget theirs below, and are brought this one.
    const same = before.filter((x) => x.machineId !== RUNNER_ID && x.fingerprint === node);
    const sealedOn = [...same, { machineId: RUNNER_ID, fingerprint: node }].sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));
    await putSubscription(tx, provider, person, { connectedAt: unchanged ? prior.connectedAt : isoMs(now), plan, sealedOn });
    if (provider === "xai") await scheduleGrok(tx, person, file, now);
    if (!unchanged) await reconnected({ tx, team, service, clock: service.clock }, `${provider}:${person}`);
    await signinsChanged(tx);
    return before.filter((x) => x.machineId !== RUNNER_ID && x.fingerprint !== node).map((x) => x.machineId);
  });
  await forgetSecret({ service, team }, signinSecret(provider, person), others, `${person}'s earlier ${provider} sign-in`);
  return print;
}

export const GROK_RENEW_JOB = "vault.grok_renew";
export const GROK_RENEW_MS = 85_000;

export async function grokRenewalDue(service: Service, team: string, person: string, from: string): Promise<boolean> {
  const result = await service.db.transaction(team, async tx => {
    const [row] = await tx<{ renewing: string | null; set_ms: string }[]>`select renewing, set_ms from hosted_model_signins
      where provider = 'xai' and person_id = ${person} and fingerprint = ${from} for update`;
    if (!row) return false;
    if (!row.renewing) return true;
    const retryAtMs = Number(row.set_ms) + GROK_RENEW_MS;
    if (retryAtMs > service.clock.now()) throw Object.assign(new Error("Grok Build is still renewing this sign-in."), { retryAtMs });
    const held = (await subscription(tx, "xai", person, true))?.sealedOn ?? [];
    await remove(tx, "xai", person);
    return held.map(entry => entry.machineId).filter(machine => machine !== RUNNER_ID);
  });
  if (typeof result === "boolean") return result;
  await forgetSecret({ service, team }, signinSecret("xai", person), result, `${person}'s unconfirmed Grok sign-in`);
  return false;
}

async function scheduleGrok(tx: Tx, person: string, file: Uint8Array, now: number) {
  const text = new TextDecoder().decode(file);
  const expiry = signinExpiresAt(text);
  if (expiry === undefined || !signinSecrets(text).some(([name]) => name === "GROK_REFRESH_TOKEN")) return;
  await addJob(tx, GROK_RENEW_JOB, { person, from: fingerprint(file) }, Math.max(0, Math.ceil((expiry - now - RENEW_BEFORE_MS) / 1000)));
}

export async function keepGrokRenewal(service: Service, team: string, person: string, from: string, file: Uint8Array): Promise<boolean> {
  const print = signinPrint(file, "xai");
  if (!print) throw new Error("Grok Build didn't save a valid sign-in.");
  return service.db.transaction(team, async tx => {
    const now = service.clock.now();
    const next = fingerprint(file);
    const sealed = await seal({ tx, service }, file);
    const changed = await tx`update hosted_model_signins set sealed = ${sealed}, fingerprint = ${next}, set_ms = ${now}, renewing = null
      where provider = 'xai' and person_id = ${person} and fingerprint = ${from} and renewing = ${from} returning 1`;
    if (!changed.length) return false;
    if (next === from) {
      if ((signinExpiresAt(new TextDecoder().decode(file)) ?? 0) > now) await addJob(tx, GROK_RENEW_JOB, { person, from }, 60);
      return false;
    }
    const sub = await subscription(tx, "xai", person, true);
    if (!sub) return false;
    await putSubscription(tx, "xai", person, { ...sub, sealedOn: [{ machineId: RUNNER_ID, fingerprint: print }] });
    await scheduleGrok(tx, person, file, now);
    return true;
  });
}

/** The plan a check found the person's sign-in on, when it changed. */
export async function keepPlan(service: Service, team: string, provider: ModelProvider, person: string, plan: string): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    await tx`update hosted_model_signins set plan = ${plan} where provider = ${provider} and person_id = ${person}`;
    await tx`update model_accounts set data = data || jsonb_build_object('plan', ${plan}::text) where provider = ${provider} and account = ${person}`;
  });
}

/** The person's sign-in replaced by a computer's refresh of it (`file`), only while theirs is still the one it
 * refreshed (`from`); whether it was. */
export async function refreshed(service: Service, team: string, provider: ModelProvider, person: string, file: Uint8Array, from: string): Promise<boolean> {
  return service.db.transaction(team, async (tx) => {
    const sealed = await seal({ tx, service }, file);
    const done = await tx`update hosted_model_signins set sealed = ${sealed}, fingerprint = ${fingerprint(file)}, set_ms = ${service.clock.now()}
      where provider = ${provider} and person_id = ${person} and fingerprint = ${from} returning 1`;
    return done.length > 0;
  });
}

/** The pass that renews the team's ChatGPT sign-ins and brings each to its computers (src/vault/chatgpt_renew.ts). */
export const RENEW_JOB = "vault.chatgpt_renew";

/** How long before a ChatGPT sign-in's access ends the service renews it, as a turn on fleetd's computers starts. */
export const RENEW_AHEAD_MS = 3 * 24 * 60 * 60_000;

/** A pass's claim on the person's ChatGPT renewal while a computer of the team's renews it: none of fleetd's computers
 * and no service instance takes the renewal while it holds. */
export const renewalLease = (person: string) => `${RENEW_JOB}:${person}`;
/** How long a pass's claim holds unless a renewed or newer copy is kept first: past the next passes, so a renewal
 * whose answer was lost is brought back before one of fleetd's computers could renew the spent copy. */
export const RENEWAL_HOLD_SECONDS = 2 * 3_600;

// In an older row `renewing` holds a session id. New owners have distinct namespaces so a dropped response cannot turn
// a spent grant back into an available one after the lease expires.
export const nodeOwner = (machine: string) => `node:${machine}`;
export const serviceOwner = (holder: string) => `service:${holder}`;

/** Reserve the grant and take the short cross-version lease in one transaction. A later pass
 * can only reconcile the selected node, never ask another to rotate the same copy. */
export async function claimRenewal(tx: Tx, person: string, fingerprint: string, holder = RENEW_JOB, machine?: string): Promise<boolean> {
  const [row] = await tx<{ fingerprint: string; held: boolean }[]>`
    select fingerprint, (renewing like 'node:%' or renewing like 'service:%' or ${computerUp(tx, tx`renewing`)}) as held
    from hosted_model_signins where provider = 'openai' and person_id = ${person} for update`;
  if (row?.fingerprint !== fingerprint || row.held || !(await acquireLease(tx, renewalLease(person), holder, RENEWAL_HOLD_SECONDS))) return false;
  await tx`update hosted_model_signins set renewing = ${machine ? nodeOwner(machine) : serviceOwner(holder)} where provider = 'openai' and person_id = ${person}`;
  return true;
}

/** A definitive non-exchange releases only its own reservation. Successful saves clear it with
 * the fingerprint change. An ambiguous exchange keeps it until reconciled or signed in anew. */
export async function releaseRenewal(tx: Tx, person: string, holder = RENEW_JOB, machine?: string): Promise<void> {
  await tx`update hosted_model_signins set renewing = null where provider = 'openai' and person_id = ${person}
    and renewing = ${machine ? nodeOwner(machine) : serviceOwner(holder)}`;
  await releaseLease(tx, renewalLease(person), holder);
}

/**
 * Where the person's ChatGPT sign-in is held once the copy kept on fleetd's computers is a new one (`print`: renewed,
 * or brought back from the computer `from`): there and on `from`. A computer that leaves its renewal to the workspace
 * holds a spent copy until the spread brings it this one, so it is left out and runs none of the person's work
 * meanwhile; an older node keeps its own sign-in, which it renews itself (the hub's model_accounts/renew.ts).
 */
export async function heldAfterRenewal(tx: Tx, sealedOn: ModelSubscription["sealedOn"], print: string, from?: string): Promise<ModelSubscription["sealedOn"]> {
  const held = [RUNNER_ID, ...(from === undefined ? [] : [from])].map((machineId) => ({ machineId, fingerprint: print }));
  for (const x of sealedOn) {
    if (held.some((h) => h.machineId === x.machineId)) continue;
    const link = await machineLink(tx, x.machineId);
    if (x.fingerprint === print || (link !== undefined && !link.capabilities.includes(CAP_MODEL_SIGNIN_RENEW))) held.push(x);
  }
  return held.sort(byMachine);
}

/**
 * A ChatGPT sign-in the service renewed (`file`), in the transaction that kept it:
 * the team's computers holding the spent copy run none of the person's work on it, and a pass brings them the renewed
 * one at once.
 */
export async function renewedOnFleetd(tx: Tx, person: string, file: Uint8Array): Promise<void> {
  const [sub, print] = [await subscription(tx, "openai", person, true), signinPrint(file, "openai")];
  if (sub === undefined || print === undefined) return;
  await putSubscription(tx, "openai", person, { ...sub, plan: (await planOf(tx, "openai", person)) ?? sub.plan, sealedOn: await heldAfterRenewal(tx, sub.sealedOn, print) });
  if (sub.sealedOn.some((x) => x.machineId !== RUNNER_ID)) await addJob(tx, RENEW_JOB, {});
}

/** The person's sign-in and its record gone: none of their work runs on it again. */
export async function remove(tx: Tx, provider: ModelProvider, person: string): Promise<boolean> {
  const gone = await tx`delete from hosted_model_signins where provider = ${provider} and person_id = ${person} returning 1`;
  await removeSubscription(tx, provider, person);
  return gone.length > 0;
}

/** The team's first owner still on it: whose sign-in a start from before per-person sign-ins runs on, as the team's
 * became theirs. */
export async function firstOwner(tx: Tx): Promise<string | undefined> {
  const [row] = await tx<{ person_id: string }[]>`select person_id from people where role = 'owner' and removed_ms is null order by created_ms, person_id limit 1`;
  return row?.person_id;
}
