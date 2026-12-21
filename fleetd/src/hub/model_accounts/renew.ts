// Only the workspace elects a ChatGPT refresh owner. Codex sessions, including long-running
// ones, ask their host for current access tokens and cannot themselves spend a refresh grant.
// A machine that misses a rotation is not a holder until it's brought the current copy again.
import type { ClaudeSealedOn } from "../../shared/contracts.ts";
import { RENEW_BEFORE_MS as GROK_RENEW_BEFORE_MS } from "../../node/runner/grok_spec.ts";
import type { Hub } from "../api/hub.ts";
import { spread } from "../claude_accounts/spread.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { store } from "../store/hub_store.ts";
import { ModelAccountStore } from "./index.ts";
import { PROVIDERS, type Provider } from "./providers.ts";

/** How long before a sign-in's access ends the workspace renews it. */
export const RENEW_BEFORE_MS = 24 * 60 * 60_000;

type Copy = { machineId: string; fingerprint: string; expiresAtMs: number };

const renewing = new WeakMap<Hub, Promise<void>>();

// A second sweep while one is awaiting a node must not elect a second holder of the same grant.
export function renewSignins(hub: Hub): Promise<void> {
  const ongoing = renewing.get(hub);
  if (ongoing) return ongoing;
  const pass = renewAll(hub).finally(() => renewing.delete(hub));
  renewing.set(hub, pass);
  return pass;
}

/** Renews each person's sign-in that is due, on each provider whose sign-ins the workspace renews; one person's
 * failure never stops the others'. */
async function renewAll(hub: Hub): Promise<void> {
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
  // Only current holders vote. A machine offline during logout might still hold the previous
  // account, even one whose expiry is later. Rejoining machines get the current copy via spread.
  const machines = before.sealedOn.map((x) => x.machineId);
  const online = machines.filter((m) => ready(hub, m, s.provider));
  // The chosen holder may have spent the single-use grant just before losing its link. Do not
  // elect another copy until that same holder reports the result, even after a hub restart.
  const pending = s.pendingRenewal(personId);
  if (!online.length || (pending && !online.includes(pending.machineId))) return false;
  const copies: Copy[] = [];
  const gone: string[] = [];
  for (const m of online) {
    const copy = await copyOn(hub, s.provider, personId, m, false);
    if (copy) copies.push(copy);
    else gone.push(m);
  }
  if (s.subscription(personId)?.connectedAt !== before.connectedAt) return false;
  const owner = pending && copies.find((c) => c.machineId === pending.machineId);
  if (pending && !owner) return false;
  let newest = owner ?? copies.reduce<Copy | undefined>((a, b) => (a === undefined || b.expiresAtMs > a.expiresAtMs ? b : a), undefined);
  // A changed fingerprint reconciles the previous rotation; spread it before another renewal.
  const buffer = s.provider.name === "xai" ? GROK_RENEW_BEFORE_MS : RENEW_BEFORE_MS;
  if (newest && (!pending || newest.fingerprint === pending.fingerprint) && newest.expiresAtMs - hub.clock.now() <= buffer) {
    if (!pending) s.beginRenewal(personId, newest);
    newest = await copyOn(hub, s.provider, personId, newest.machineId, true);
    if (!newest || s.subscription(personId)?.connectedAt !== before.connectedAt) return false;
  }
  if (!newest) {
    if (gone.length === 0) return false;
    const now = s.subscription(personId);
    if (now && now.connectedAt === before.connectedAt) s.putSubscription(personId, { ...now, sealedOn: now.sealedOn.filter((x) => !gone.includes(x.machineId)) });
    return false;
  }
  // Bring the newest to each other online holder. Drop outdated copies that are unreachable.
  const held: ClaudeSealedOn[] = [{ machineId: newest.machineId, fingerprint: newest.fingerprint }];
  for (const c of copies) {
    if (c.machineId === newest.machineId) continue;
    if (s.subscription(personId)?.connectedAt !== before.connectedAt) return false;
    if (c.fingerprint === newest.fingerprint || (await bring(hub, s.provider, personId, newest.machineId, c.machineId)) === newest.fingerprint) {
      held.push({ machineId: c.machineId, fingerprint: newest.fingerprint });
    }
  }
  const now = s.subscription(personId);
  if (!now || now.connectedAt !== before.connectedAt) return false; // signed in anew meanwhile: that one stands
  // Never count a spent copy on an offline or pre-Codex node as a holder after it upgrades.
  for (const x of now.sealedOn) {
    if (online.includes(x.machineId)) continue;
    if (x.fingerprint === newest.fingerprint) held.push(x);
  }
  const sealedOn = held.sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));
  const same = sealedOn.length === now.sealedOn.length && sealedOn.every((x, i) => x.machineId === now.sealedOn[i]!.machineId && x.fingerprint === now.sealedOn[i]!.fingerprint);
  if (same && !s.pendingRenewal(personId)) return false;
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
