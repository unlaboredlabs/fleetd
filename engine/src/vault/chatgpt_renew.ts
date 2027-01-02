// ChatGPT issues single-use refresh tokens. The team keeps one sealed copy per person. Service starts
// and linked machines share the same Postgres lease; a computer still finishing a turn started under an older version
// also holds its original claim until that turn returns its renewal. A linked node that refreshed while we were away
// can still bring back a newer copy of the same account. The spread gives the new copy to every machine that leaves
// renewal to the workspace.
//
// The pass runs as a job of the team's every RENEW_EVERY_SECONDS while anyone has a ChatGPT sign-in (`ensureRenewals`,
// started by each spread), and at once after a sign-in on a computer (`renewSoon`), one at a time on any instance (its
// key). A sign-in is never logged, returned or kept but sealed; a pass that fails says so in the log and the next one
// tries again.
import { randomUUID } from "node:crypto";
import { accountOf, expiresAt, planOf } from "fleetd/box/codex";
import type { PersonId } from "fleetd/contracts";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_CODEX, CAP_MODEL_SIGNIN_RENEW } from "fleetd/shared/node_link";
import { acquireLease, addJob, eventsFirst, failure, outsideJob, releaseLease, type Service, type Tx } from "../area.ts";
import { machineLink } from "../link/rows.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { machineSignins } from "../plugs/own.ts";
import { computerUp } from "../plugs/sign_in.ts";
import { claimRenewal, fingerprint, heldAfterRenewal, nodeOwner, releaseRenewal, RENEW_AHEAD_MS, RENEW_JOB, signinPrint } from "./kept_signins.ts";
import { putSubscription, subscription, subscriptions } from "./model_accounts.ts";
import { sessionCall } from "./node.ts";
import { type On, within } from "./passes.ts";
import { spreadSecrets } from "./secret_spread.ts";
import { boxPublicKey, open, openBox, seal } from "./team_keys.ts";

export { RENEW_JOB };
/** How often the pass looks: a renewal comes days ahead, so a missed look costs nothing. */
export const RENEW_EVERY_SECONDS = 30 * 60;
/** The team's own machines may keep and renew the sign-ins themselves (`machineSignins`, src/plugs/own.ts), Grok's too. */
const everySeconds = () => machineSignins()?.renewEverySeconds ?? RENEW_EVERY_SECONDS;
const anyToRenew = async (tx: Tx) => (await tx`select 1 from model_accounts where provider = any(${tx.array(machineSignins() ? ["openai", "xai"] : ["openai"], "text")}) limit 1`).length > 0;
/** The chain's lease outlives a run's lease and its retries. */
const RENEW_HOLD_SECONDS = 3 * 3_600;
/** How long before a sign-in's access ends the pass renews it: a day before one of fleetd's computers would. */
export const renewBefore = () => RENEW_AHEAD_MS + 24 * 60 * 60_000;

/** A computer's copy of the person's sign-in, as its node tells it. */
type Copy = { machineId: string; fingerprint: string; expiresAtMs: number };
/** The copy kept on fleetd's computers, as a node would tell it, with its row's own fingerprint. */
type Kept = { print: string; row: string; account: string; expiresAtMs: number; held: boolean; owner: string | null };

/** The person's kept copy: its row's fingerprint and whether a live one of fleetd's computers holds its renewal. */
async function keptRow(tx: Tx, personId: PersonId) {
  const [row] = await tx<{ sealed: Uint8Array; fingerprint: string; held: boolean; owner: string | null }[]>`
    select sealed, fingerprint, renewing as owner,
      (renewing like 'service:%' or ${computerUp(tx, tx`renewing`)}) as held
    from hosted_model_signins where provider = 'openai' and person_id = ${personId} for update`;
  return row;
}

async function kept(tx: Tx, service: Service, personId: PersonId): Promise<Kept | undefined> {
  const row = await keptRow(tx, personId);
  const file = row && (await open({ tx, service }, new Uint8Array(row.sealed)));
  if (!row || !file) return undefined;
  try {
    const text = new TextDecoder().decode(file);
    const [print, account, at] = [signinPrint(file, "openai"), accountOf(text), expiresAt(text)];
    return print !== undefined && account !== undefined && at !== undefined ? { print, row: row.fingerprint, account, expiresAtMs: at, held: row.held, owner: row.owner } : undefined;
  } finally {
    file.fill(0);
  }
}

/** The team's computers whose node holds a person's ChatGPT sign-in for the workspace to renew: linked, new enough. */
async function computers(tx: Tx): Promise<string[]> {
  const out: string[] = [];
  for (const m of await ownRunners(tx)) {
    const link = await machineLink(tx, m);
    if (link?.linked && link.capabilities.includes(CAP_MODEL_SIGNIN_RENEW)) out.push(m);
  }
  return out;
}

/** The person's copy on `machineId`, renewed first with `renew`; none when it holds none. */
async function copyOn(o: On, personId: PersonId, machineId: string, renew: boolean): Promise<Copy | undefined> {
  const out = await sessionCall(o, machineId, { op: "model_signin_renew", provider: "openai", personId, ...(renew ? { renew: true } : {}) });
  return typeof out.fingerprint === "string" && typeof out.expiresAtMs === "number" ? { machineId, fingerprint: out.fingerprint, expiresAtMs: out.expiresAtMs } : undefined;
}

/** Whether `machineId` is recorded holding the person's sign-in `print` of `account`: by the refresh token's
 * fingerprint, or by the account's, as a computer's sign-in was recorded before the workspace renewed them. */
const recorded = (sealedOn: { machineId: string; fingerprint: string }[], machineId: string, print: string, account: string | undefined) =>
  sealedOn.some((x) => x.machineId === machineId && (x.fingerprint === print || (account !== undefined && x.fingerprint === fingerprintOf(account))));

/**
 * The copy `c` brought from its computer, sealed to the team's box key, and kept on fleetd's computers in place of
 * `was`: only a later copy of the same account, or with none kept, the one recorded as made there; and only while
 * nothing changed meanwhile (a new sign-in, a computer taking the renewal). Whether it was kept.
 */
async function bringBack(o: On, personId: PersonId, c: Copy, was: Kept | undefined): Promise<boolean> {
  const to = await within(o, (tx) => boxPublicKey({ tx, service: o.service }));
  const sealed = (await sessionCall(o, c.machineId, { op: "model_signin_reseal", provider: "openai", personId, to })).sealed;
  if (typeof sealed !== "string") return false;
  return within(o, async (tx) => {
    await eventsFirst(tx);
    const at = { tx, service: o.service };
    const file = await openBox(at, new Uint8Array(Buffer.from(sealed, "base64")));
    if (!file) return false;
    try {
      const text = new TextDecoder().decode(file);
      const [print, ends] = [signinPrint(file, "openai"), expiresAt(text)];
      if (print !== c.fingerprint || ends === undefined) return false;
      if (was && (accountOf(text) !== was.account || ends <= was.expiresAtMs)) return false;
      const row = await keptRow(tx, personId);
      const sub = await subscription(tx, "openai", personId, true);
      if (!sub || (was ? row?.fingerprint !== was.row || row.held : row !== undefined)) return false;
      if (row?.owner?.startsWith("node:") && row.owner !== nodeOwner(c.machineId)) return false;
      if (!was && !recorded(sub.sealedOn, c.machineId, print, accountOf(text))) return false;
      const plan = planOf(text);
      await tx`insert into hosted_model_signins (provider, person_id, sealed, fingerprint, plan, set_ms)
        values ('openai', ${personId}, ${await seal(at, file)}, ${fingerprint(file)}, ${plan}, ${o.service.clock.now()})
        on conflict (team_id, provider, person_id) do update set sealed = excluded.sealed, fingerprint = excluded.fingerprint, plan = excluded.plan, set_ms = excluded.set_ms, renewing = null`;
      await putSubscription(tx, "openai", personId, { ...sub, plan, sealedOn: await heldAfterRenewal(tx, sub.sealedOn, print, c.machineId) });
      // Kept: a pass's claim on the renewal ends, so one of fleetd's computers may renew this copy in its days.
      await releaseRenewal(tx, personId);
      return true;
    } finally {
      file.fill(0);
    }
  });
}

/** The person's sign-in: a newer copy on a computer brought back, else the kept one renewed through one computer
 * holding it, when due. */
async function renewOne(o: On, personId: PersonId): Promise<void> {
  const { sub, was, machines } = await within(o, async (tx) => ({
    sub: await subscription(tx, "openai", personId),
    was: await kept(tx, o.service, personId),
    machines: await computers(tx),
  }));
  // One of fleetd's computers renews it now: nothing else touches it until it has.
  if (!sub || was?.held) return;
  const copies: Copy[] = [];
  for (const m of machines) {
    if (!sub.sealedOn.some((x) => x.machineId === m)) continue;
    if (was?.owner?.startsWith("node:") && was.owner !== nodeOwner(m)) continue;
    try {
      const c = await copyOn(o, personId, m, false);
      if (c) copies.push(c);
    } catch (e) {
      console.warn(`secrets: ${personId}'s ChatGPT sign-in on ${m} wasn't read: ${failure(e)}`);
    }
  }
  // With none kept, a copy on a computer recorded holding the person's sign-in: bringBack checks it is that one.
  const later = copies
    .filter((c) => c.fingerprint !== was?.print && (was ? c.expiresAtMs > was.expiresAtMs : sub.sealedOn.some((x) => x.machineId === c.machineId)))
    .sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  for (const c of later) {
    try {
      if (await bringBack(o, personId, c, was)) {
        console.info(`secrets: ${personId}'s ChatGPT sign-in on ${c.machineId} is the newest: kept on fleetd's computers`);
        return;
      }
    } catch (e) {
      console.warn(`secrets: ${personId}'s ChatGPT sign-in on ${c.machineId} wasn't brought back: ${failure(e)}`);
    }
  }
  // An owner whose reply didn't reach us may still return a newer copy. Don't send another
  // exchange request while waiting, even if a different instance now runs the pass.
  if (was?.owner?.startsWith("node:")) return;
  // Due from the pass's day on, the service's days too: whichever claims the renewal first makes it.
  if (!was || was.expiresAtMs - o.service.clock.now() > renewBefore()) return;
  // Older machines may return a renewal already made, but never start their retired program.
  const holder = await within(o, async (tx) => {
    for (const c of copies) if (c.fingerprint === was.print && (await machineLink(tx, c.machineId))?.capabilities.includes(CAP_CODEX)) return c;
    return undefined;
  });
  if (!holder) return;
  // Claimed first, unless one of fleetd's computers holds it or the copy moved on meanwhile: none of them takes it
  // while a computer of the team's renews it.
  if (!(await within(o, (tx) => claimRenewal(tx, personId, was.row, RENEW_JOB, holder.machineId)))) return;
  // One computer renews it, never a second on the same copy. Should its answer be lost after OpenAI renewed it, the
  // claim holds on, and the next pass finds its copy the newest and brings it back.
  const renewed = await copyOn(o, personId, holder.machineId, true);
  if (!renewed || renewed.fingerprint === was.print) {
    await within(o, (tx) => releaseRenewal(tx, personId, RENEW_JOB, holder.machineId));
    throw new Error(`${holder.machineId} didn't renew it`);
  }
  if (!(await bringBack(o, personId, renewed, was))) throw new Error(`${holder.machineId} renewed it, but it wasn't kept: the next pass brings it back`);
  console.info(`secrets: ${personId}'s ChatGPT sign-in was renewed through ${holder.machineId}`);
}

/** One pass over the team's ChatGPT sign-ins, then the spread that brings each as kept to the computers lacking it.
 * One person's failure never stops the others'. */
export async function renewSignins(o: On): Promise<void> {
  const people = await within(o, async (tx) => [...(await subscriptions(tx, "openai")).keys()]);
  for (const personId of people) {
    try {
      await renewOne(o, personId);
    } catch (e) {
      console.warn(`secrets: ${personId}'s ChatGPT sign-in wasn't renewed: ${failure(e)}`);
    }
  }
  await spreadSecrets(o);
}

/** Starts the team's chain of passes if none runs and anyone has a ChatGPT sign-in. */
export async function ensureRenewals(tx: Tx): Promise<void> {
  if (!(await anyToRenew(tx)) || (await tx`select 1 from leases where name = ${RENEW_JOB} and expires_at >= now()`).length > 0) return;
  const chain = randomUUID();
  if (await acquireLease(tx, RENEW_JOB, chain, RENEW_HOLD_SECONDS)) await addJob(tx, RENEW_JOB, { chain }, everySeconds());
}

/** One pass at once, beside the chain: after a sign-in made on a computer of the team's. */
export const renewSoon = (tx: Tx) => addJob(tx, RENEW_JOB, {});

/** `vault.chatgpt_renew`: a pass, then the chain's next unless nobody has a sign-in to renew; a pass of no chain
 * (`renewSoon`) runs once. Never two at once (its key). */
export const renewJob = outsideJob(
  async (run, job) => {
    const o = { service: run.service, team: run.team };
    const { chain } = job.data as { chain?: string };
    if (chain !== undefined && !(await within(o, (tx) => acquireLease(tx, RENEW_JOB, chain, RENEW_HOLD_SECONDS)))) return;
    await (machineSignins()?.renew ?? renewSignins)(o);
    if (chain === undefined) return;
    await within(o, async (tx) => {
      if (await anyToRenew(tx)) await addJob(tx, RENEW_JOB, { chain }, everySeconds());
      else await releaseLease(tx, RENEW_JOB, chain);
    });
  },
  { key: () => RENEW_JOB },
);
