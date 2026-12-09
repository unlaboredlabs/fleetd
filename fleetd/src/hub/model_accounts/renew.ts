// One ChatGPT sign-in per person on every machine that runs their work. fx renews a sign-in every few days, and each
// renewal spends the renewal token it used: a machine renewing a copy another machine renewed already would sign the
// person out. So the workspace renews it, at each sweep, a day before its access ends, through one machine (the one
// holding the newest copy), and brings the renewed one to the others at once (../claude_accounts/spread.ts). fx there
// takes the file it finds renewed under it rather than renew its own, and well before its own renewal, which fx makes
// only in the last minute. A machine that missed a renewal (offline) holds it no more until it is brought the new one,
// so no work runs on its spent copy; a node never trades a newer copy for an older one (node/actions/model_signin.ts).
// Should fx renew a copy by itself (the workspace was away that day), the newest copy any machine reports wins.
import type { ClaudeSealedOn } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { spread } from "../claude_accounts/spread.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { store } from "../store/hub_store.ts";
import { ModelAccountStore } from "./index.ts";
import { PROVIDERS, type Provider } from "./providers.ts";

/** How long before a sign-in's access ends the workspace renews it. */
export const RENEW_BEFORE_MS = 24 * 60 * 60_000;

type Copy = { machineId: string; fingerprint: string; expiresAtMs: number };

/** Renews each person's sign-in that is due, on each provider whose sign-ins the workspace renews; one person's
 * failure never stops the others'. */
export async function renewSignins(hub: Hub): Promise<void> {
  let changed = false;
  for (const provider of PROVIDERS) {
    if (!provider.renews) continue;
    const s = new ModelAccountStore(hub.db, provider);
    for (const personId of s.subscriptions().keys()) {
      try {
        changed = (await renewOne(hub, s, personId)) || changed;
      } catch (e) {
        console.warn(`${personId}'s ${provider.title} sign-in not renewed:`, (e as Error).message);
      }
    }
  }
  if (changed) await spread(hub);
}

const ready = (hub: Hub, m: string, provider: Provider) => linked(hub, m) && nodeCan(hub, m, provider.spreadsWith);

/** Asks `machine` for its copy of the person's sign-in, renewed first with `renew`. */
async function copyOn(hub: Hub, provider: Provider, personId: string, machineId: string, renew: boolean): Promise<Copy | undefined> {
  const out = await sessionCall(hub, machineId, { op: "model_signin_renew", provider: provider.name, personId, ...(renew ? { renew: true as const } : {}) });
  return typeof out.fingerprint === "string" && typeof out.expiresAtMs === "number" ? { machineId, fingerprint: out.fingerprint, expiresAtMs: out.expiresAtMs } : undefined;
}

/** The person's sign-in renewed when due and held only where it is the newest; true when another machine must be
 * brought it. */
async function renewOne(hub: Hub, s: ModelAccountStore, personId: string): Promise<boolean> {
  const before = s.subscription(personId);
  if (!before) return false;
  // Each online machine's copy, recorded as holding it or not (one that missed a renewal, or kept a newer copy than it
  // was brought): the newest wins, one fx renewed by itself included.
  const machines = [...new Set([...before.sealedOn.map((x) => x.machineId), ...store(hub).machinesList().filter((m) => m.agentsMac !== true).map((m) => m.machineId)])];
  const online = machines.filter((m) => ready(hub, m, s.provider));
  if (!before.sealedOn.some((x) => online.includes(x.machineId))) return false;
  const copies: Copy[] = [];
  const gone: string[] = [];
  for (const m of online) {
    const copy = await copyOn(hub, s.provider, personId, m, false);
    if (copy) copies.push(copy);
    else if (before.sealedOn.some((x) => x.machineId === m)) gone.push(m);
  }
  let newest = copies.reduce<Copy | undefined>((a, b) => (a === undefined || b.expiresAtMs > a.expiresAtMs ? b : a), undefined);
  if (newest && newest.expiresAtMs - hub.clock.now() <= RENEW_BEFORE_MS) {
    newest = (await copyOn(hub, s.provider, personId, newest.machineId, true)) ?? newest;
  }
  if (!newest) {
    if (gone.length === 0) return false;
    const now = s.subscription(personId);
    if (now && now.connectedAt === before.connectedAt) s.putSubscription(personId, { ...now, sealedOn: now.sealedOn.filter((x) => !gone.includes(x.machineId)) });
    return false;
  }
  // The newest to each other online holder with an older copy, before it is no longer the one held: its fx takes it
  // long before its own renewal would. Those it couldn't be brought to, and those offline, hold it no more until it is.
  const held: ClaudeSealedOn[] = [{ machineId: newest.machineId, fingerprint: newest.fingerprint }];
  for (const c of copies) {
    if (c.machineId === newest.machineId) continue;
    if (c.fingerprint === newest.fingerprint || (await bring(hub, s.provider, personId, newest.machineId, c.machineId)) === newest.fingerprint) {
      held.push({ machineId: c.machineId, fingerprint: newest.fingerprint });
    }
  }
  const now = s.subscription(personId);
  if (!now || now.connectedAt !== before.connectedAt) return false; // signed in anew meanwhile: that one stands
  // One offline keeps holding it while its copy is the newest; a node too old to leave renewals to the workspace keeps
  // its own sign-in, made there, as before.
  for (const x of now.sealedOn) {
    if (online.includes(x.machineId)) continue;
    if (x.fingerprint === newest.fingerprint || (linked(hub, x.machineId) && !nodeCan(hub, x.machineId, s.provider.spreadsWith))) held.push(x);
  }
  const sealedOn = held.sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));
  const same = sealedOn.length === now.sealedOn.length && sealedOn.every((x, i) => x.machineId === now.sealedOn[i]!.machineId && x.fingerprint === now.sealedOn[i]!.fingerprint);
  if (same) return false;
  s.putSubscription(personId, { ...now, sealedOn });
  return now.sealedOn.some((x) => !held.some((h) => h.machineId === x.machineId));
}

/** The person's sign-in on `from` sealed to `to` and kept there: the fingerprint `to` then holds, undefined when it
 * couldn't be brought. */
async function bring(hub: Hub, provider: Provider, personId: string, from: string, to: string): Promise<string | undefined> {
  const box = store(hub).machinesList().find((m) => m.machineId === to)?.boxPubKey;
  if (!box) return undefined;
  try {
    const sealed = (await sessionCall(hub, from, { op: "model_signin_reseal", provider: provider.name, personId, to: box })).sealed;
    if (typeof sealed !== "string") return undefined;
    const got = (await sessionCall(hub, to, { op: "model_signin_secret", provider: provider.name, personId, set: { sealed } })).fingerprint;
    return typeof got === "string" ? got : undefined;
  } catch (e) {
    console.warn(`${personId}'s ${provider.title} sign-in not brought to ${to}:`, (e as Error).message);
    return undefined;
  }
}
