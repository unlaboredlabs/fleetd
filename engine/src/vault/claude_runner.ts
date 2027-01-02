// The team's Claude accounts on its hosted runner and on each computer of its own (the hub's claude_accounts/runner.ts),
// with nobody saving them again. The app seals a key or token to the machines there are when it is saved, and the
// runner's own box key may change after the save (the team's hosted machine identity may be made again), and one that
// joined after the save holds nothing yet, so the service brings it the key. On the hub a machine holding the account
// seals it to the runner again; a team here may have no machine at all, so the service keeps a copy of its own.
//
// - The copy: a node that holds the account seals it to the team's box key (`claude_account_reseal`), and it rests in
//   `claude_account_copies` sealed under the team's seal key (./team_keys.ts) with the account it is and the value's
//   fingerprint. It is made at the first link or save that finds it missing or older than the account, and goes with
//   the account (./claude_accounts.ts).
// - The runner: each time it links (src/link/socket.ts), and after a save while it holds nothing, the copy is sealed to
//   the box key it linked with and relayed (`claude_account_secret`), with the hub key's endpoint, and the runner is
//   recorded as holding it once it answers the same fingerprint.
// - A computer of the team's that runs agents (src/machines/own_runners.ts): the same, as it links, and as any
//   other machine links or after a save while it doesn't hold the account as it is now. `sealedOn` names a machine by
//   its id alone, and a fresh home may join under the id of one that held it (a rejoin, or a removal then a join):
//   so, like the runner, a computer that links gets each account again whatever was recorded.
//
// No key or token is logged, returned or kept but sealed; a pass that fails says so in the log and the next link tries
// again.
import type { ClaudeAccount, ClaudeSealedOn } from "fleetd/contracts";
import { CAP_ACCOUNT_SLOTS } from "fleetd/shared/node_link";
import { accountKey, CAP_CLAUDE_ACCOUNTS } from "fleetd/hub/claude_accounts/setup";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { CAP_CLAUDE_RESEAL } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { failure, type Service, type Tx } from "../area.ts";
import { machineBoxKey, machineLink } from "../link/rows.ts";
import { ownRunners } from "../machines/own_runners.ts";
import * as accounts from "./claude_accounts.ts";
import { sessionCall } from "./node.ts";
import { type On, onePass, want, where, within } from "./passes.ts";
import { boxPublicKey, open, openBox, seal, sealTo } from "./team_keys.ts";

/** An account the team has, where it is held now, and the hub key's endpoint. */
type Held = { account: ClaudeAccount; on: ClaudeSealedOn[]; endpoint?: string };

const shown = (account: ClaudeAccount) => (account.kind === "hub" ? "the workspace's API key" : `${account.personId}'s subscription`);
async function heldAll(tx: Tx): Promise<Held[]> {
  const out: Held[] = [];
  const api = await accounts.hubApi(tx);
  if (api) out.push({ account: { kind: "hub" }, on: api.sealedOn, ...(api.endpoint !== undefined ? { endpoint: api.endpoint } : {}) });
  for (const [personId, sub] of await accounts.subscriptions(tx)) out.push({ account: accounts.accountFromKey(personId) ?? { kind: "person", personId }, on: sub.sealedOn });
  return out.filter((h) => h.on.length > 0);
}

async function heldNow(tx: Tx, account: ClaudeAccount): Promise<Held | undefined> {
  return (await heldAll(tx)).find((h) => accountKey(h.account) === accountKey(account));
}

/** Whether the service keeps a copy of the account as it is now. */
async function copied(tx: Tx, h: Held): Promise<boolean> {
  const [row] = await tx<{ fingerprint: string }[]>`select fingerprint from claude_account_copies where account = ${accountKey(h.account)}`;
  return row !== undefined && row.fingerprint === want(h);
}

/** The copy's value, while it is the account's as it is now; the caller zeroes it. */
async function copyOf(tx: Tx, service: Service, h: Held): Promise<Uint8Array | undefined> {
  const key = accountKey(h.account);
  const [row] = await tx<{ fingerprint: string; sealed: Uint8Array }[]>`select fingerprint, sealed from claude_account_copies where account = ${key}`;
  if (!row || row.fingerprint !== want(h)) return undefined;
  const plain = await open({ tx, service }, new Uint8Array(row.sealed));
  if (!plain) return undefined;
  try {
    const kept = JSON.parse(Buffer.from(plain).toString("utf8")) as { account?: unknown; value?: unknown };
    // Sealed for another account's row: it isn't this one's.
    return kept.account === key && typeof kept.value === "string" ? new Uint8Array(Buffer.from(kept.value)) : undefined;
  } catch {
    return undefined;
  } finally {
    plain.fill(0);
  }
}

/** The machines that hold the account as it is now and can seal it again: linked, and new enough. */
async function holders(tx: Tx, h: Held): Promise<string[]> {
  const out: string[] = [];
  for (const { machineId, fingerprint } of h.on) {
    if (fingerprint !== want(h)) continue;
    const link = await machineLink(tx, machineId);
    if (link?.linked && link.capabilities.includes(CAP_CLAUDE_RESEAL)) out.push(machineId);
  }
  return out;
}

/** Makes the service's copy of the account, sealed by a machine that holds it: whether one did. */
async function keep(o: On, h: Held): Promise<boolean> {
  const fingerprint = want(h);
  const key = accountKey(h.account);
  const { to, from } = await within(o, async (tx) => ({ to: await boxPublicKey({ tx, service: o.service }), from: await holders(tx, h) }));
  for (const m of from) {
    let sealed: unknown;
    try {
      sealed = (await sessionCall(o, m, { op: "claude_account_reseal", account: h.account, to })).sealed;
    } catch (e) {
      console.warn(`claude accounts: ${m} didn't seal ${shown(h.account)} for the hosted sandboxes: ${failure(e)}`);
      continue;
    }
    if (typeof sealed !== "string") continue;
    const kept = await within(o, async (tx) => {
      const at = { tx, service: o.service };
      // Saved again meanwhile: this value is no longer the account's.
      const now = await heldNow(tx, h.account);
      if (!now || want(now) !== fingerprint) return false;
      const plain = await openBox(at, new Uint8Array(Buffer.from(sealed, "base64")));
      if (!plain) return false;
      const text = Buffer.from(plain);
      const json = Buffer.from(JSON.stringify({ account: key, value: text.toString("utf8") }));
      try {
        if (fingerprintOf(text.toString("utf8")) !== fingerprint) return false;
        const box = await seal(at, json);
        await tx`insert into claude_account_copies (account, fingerprint, sealed) values (${key}, ${fingerprint!}, ${box})
          on conflict (team_id, account) do update set fingerprint = excluded.fingerprint, sealed = excluded.sealed`;
        return true;
      } finally {
        plain.fill(0);
        text.fill(0);
        json.fill(0);
      }
    });
    if (kept) {
      console.info(`claude accounts: ${shown(h.account)} is kept for the hosted sandboxes, sealed by ${m}`);
      return true;
    }
  }
  return false;
}

/** Records machine `m` as holding the account at `fingerprint` (and `h.endpoint` for the hub key), while that is still
 * the account's value. Else `m` no longer counts as holding it, and the row is written even when that changes nothing: a
 * save under way sees by it that `m` was sent something (./claude_tools.ts `relaySaved`). */
async function record(tx: Tx, h: Held, fingerprint: string, m: string): Promise<"recorded" | "again" | "gone"> {
  const put = (on: ClaudeSealedOn[]) =>
    on.some((x) => x.fingerprint === fingerprint)
      ? [...on.filter((x) => x.machineId !== m), { machineId: m, fingerprint }].sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0))
      : undefined;
  const without = (on: ClaudeSealedOn[]) => (on.some((x) => x.machineId !== m) ? on.filter((x) => x.machineId !== m) : on);
  if (h.account.kind === "hub") {
    const api = await accounts.hubApi(tx, true);
    if (!api) return "gone";
    const on = api.endpoint === h.endpoint ? put(api.sealedOn) : undefined;
    await accounts.putHubApi(tx, { ...api, sealedOn: on ?? without(api.sealedOn) });
    return on ? "recorded" : "again";
  }
  const sub = await accounts.subscription(tx, accountKey(h.account), true);
  if (!sub) return "gone";
  const on = put(sub.sealedOn);
  await accounts.putSubscription(tx, accountKey(h.account), { ...sub, sealedOn: on ?? without(sub.sealedOn) });
  return on ? "recorded" : "again";
}

/** Seals the copy to machine `m`'s box key of its link now and hands it over. */
async function bring(o: On, h: Held, m: string): Promise<void> {
  const fingerprint = want(h)!;
  const sealed = await within(o, async (tx) => {
    const to = await machineBoxKey(tx, m);
    if (!to) throw new Error(`${where(m)} gave no key to seal it to`);
    // Saved again since this pass read it: the older one isn't sent after it, as `m` may be all that holds the newer.
    const now = await heldNow(tx, h.account);
    if (!now || want(now) !== fingerprint || now.endpoint !== h.endpoint) return undefined;
    const plain = await copyOf(tx, o.service, h);
    if (!plain) throw new Error("the service keeps no copy of it");
    try {
      return Buffer.from(sealTo(new Uint8Array(Buffer.from(to, "base64")), plain)).toString("base64");
    } finally {
      plain.fill(0);
    }
  });
  if (sealed === undefined) return void toMachines(o, m);
  const set = { sealed, ...(h.endpoint !== undefined ? { endpoint: h.endpoint } : {}) };
  const got = (await sessionCall(o, m, { op: "claude_account_secret", account: h.account, set })).fingerprint;
  if (got !== fingerprint) throw new Error(`${where(m)} kept another value than the one kept for it`);
  const state = await within(o, (tx) => record(tx, h, fingerprint, m));
  if (state === "again") return void toMachines(o, m);
  if (state === "gone") return;
  console.info(`claude accounts: ${shown(h.account)} reached ${where(m)}`);
}

/** One pass: each account's copy made where missing, and brought to the runner when it links (`linked`) or lacks it,
 * and to each computer of the team's that lacks it. */
async function pass(o: On, linked: string | undefined): Promise<void> {
  const { all, runner, computers, slots } = await within(o, async (tx) => {
    const link = await machineLink(tx, RUNNER_ID);
    const all: { h: Held; copied: boolean }[] = [];
    for (const h of await heldAll(tx)) all.push({ h, copied: await copied(tx, h) });
    const computers: string[] = [];
    const slots = new Set<string>();
    if (link?.capabilities.includes(CAP_ACCOUNT_SLOTS)) slots.add(RUNNER_ID);
    for (const m of await ownRunners(tx)) {
      const l = await machineLink(tx, m);
      if (l?.linked && l.capabilities.includes(CAP_CLAUDE_ACCOUNTS)) computers.push(m);
      if (l?.capabilities.includes(CAP_ACCOUNT_SLOTS)) slots.add(m);
    }
    return { all, slots, runner: link?.linked === true && link.capabilities.includes(CAP_CLAUDE_ACCOUNTS), computers };
  });
  for (const { h, copied } of all) {
    // A runner just linked may be on a fresh home and box key: it gets each account again.
    const supports = (machine: string) => h.account.kind === "hub" || !h.account.accountId || slots.has(machine);
    const due = runner && supports(RUNNER_ID) && (linked === RUNNER_ID || !h.on.some((x) => x.machineId === RUNNER_ID));
    // A computer just linked may be a fresh home under a holder's id: it gets each account again too.
    const lacking = computers.filter(supports).filter((m) => m === linked || !h.on.some((x) => x.machineId === m && x.fingerprint === want(h)));
    try {
      if (!copied && !(await keep(o, h))) {
        for (const m of [...(due ? [RUNNER_ID] : []), ...lacking]) console.warn(`claude accounts: ${shown(h.account)} isn't on ${where(m)} yet: no machine holding it is online to seal it`);
        continue;
      }
    } catch (e) {
      console.warn(`claude accounts: ${shown(h.account)} wasn't kept for the team's machines: ${failure(e)}`);
      continue;
    }
    for (const m of [...(due ? [RUNNER_ID] : []), ...lacking]) {
      try {
        await bring(o, h, m);
      } catch (e) {
        console.warn(`claude accounts: ${shown(h.account)} isn't on ${where(m)} yet: ${failure(e)}`);
      }
    }
  }
}

const inTurn = onePass("claude accounts");

/**
 * Brings the team's accounts to its runner and its computers, off the caller's way: as `linked` (a machine of the
 * team's, or the runner) links, or after a save. Resolves when this pass is done; it never throws.
 */
export const toMachines = (o: On, linked?: string): Promise<void> => inTurn(o, () => pass(o, linked));
