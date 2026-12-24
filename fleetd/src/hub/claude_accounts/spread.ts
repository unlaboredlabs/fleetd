// The team's secrets on a machine that joined after they were saved, with nobody pasting them again: each Claude
// account (the workspace's API key, each person's subscription), the team's Gemini key, each person's own sign-in to a
// provider beside Claude (model_accounts) and each person's 1Password token. The app seals each to the machines there are when it is saved; one added later would hold none, and its
// agents would ask for a personal login. So whenever a machine links, and after each save, a machine that holds the
// secret seals it to the newcomer's box key (`claude_account_reseal`, `gemini_key_reseal`, `onepassword_token_reseal`)
// and the hub relays that box to it as a save would, with the key's endpoint. The hub passes the box through once and
// keeps only the fingerprint, never the value. The agents' Mac runs no agents and never gets one.
import type { ClaudeAccount, ClaudeSealedOn } from "../../shared/contracts.ts";
import { CAP_ACCOUNT_SLOTS, CAP_CLAUDE_RESEAL, CAP_CONNECTIONS, CAP_GEMINI_KEY, CAP_OPENAI_KEY, CAP_XAI_KEY, CAP_SECRET_RESEAL, CAP_TOOL_OPTIONS } from "../../shared/node_link.ts";
import { codingToolName } from "../../shared/tool_options.ts";
import type { Hub } from "../api/hub.ts";
import { connections } from "../connections/index.ts";
import { executors } from "../executor/index.ts";
import { link } from "../link/index.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { ModelAccountStore } from "../model_accounts/index.ts";
import { renewSignins } from "../model_accounts/renew.ts";
import { sweep } from "../sweep/index.ts";
import { PROVIDERS } from "../model_accounts/providers.ts";
import { allTokens, CAP_ONEPASSWORD, putToken, token } from "../onepassword/index.ts";
import { store } from "../store/hub_store.ts";
import { toolOptions } from "../tool_options/index.ts";
import { accountFromKey, ClaudeAccountStore } from "./index.ts";
import { CAP_CLAUDE_ACCOUNTS } from "./setup.ts";

const ready = (hub: Hub, m: string, cap: string) => linked(hub, m) && nodeCan(hub, m, cap);

const sorted = (on: ClaudeSealedOn[]) => on.sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));

/** `on` with `machine` holding the value at `fingerprint`, while it is still the value held there; else undefined. */
const holding = (on: ClaudeSealedOn[], machine: string, fingerprint: string) =>
  on.some((x) => x.fingerprint === fingerprint) ? sorted([...on.filter((x) => x.machineId !== machine), { machineId: machine, fingerprint }]) : undefined;

/** One secret the team keeps on machines, and how it moves to one more. */
type Held = {
  what: string;
  on: ClaudeSealedOn[];
  /** What a machine must say it can do to take it, and to seal it on. */
  takes: string;
  slot?: boolean;
  seals: string;
  reseal: (to: string) => { op: string } & Record<string, unknown>;
  /** The save that puts a box on a machine, with the key's endpoint. */
  put: (sealed: string) => { op: string } & Record<string, unknown>;
  /** Records that `machine` holds it at `fingerprint`. */
  record: (machine: string, fingerprint: string) => void;
  /** The value to bring (its fingerprint): absent, the first holder's. A provider whose sign-in changes as it is used
   * names its newest here. */
  want?: string;
};

const SPREAD_CONCURRENCY = 16;

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
}

/** Each secret the team keeps on machines, where it is held now. */
function held(hub: Hub, s: ClaudeAccountStore, machines: Set<string>): Held[] {
  const out: Held[] = [];
  const claude = (account: ClaudeAccount, on: ClaudeSealedOn[], endpoint: string | undefined, record: Held["record"]) =>
    out.push({
      what: account.kind === "hub" ? "the workspace's Claude API key" : "a Claude subscription",
      on,
      takes: account.kind === "person" && account.accountId !== undefined ? CAP_ACCOUNT_SLOTS : CAP_CLAUDE_ACCOUNTS,
      seals: CAP_CLAUDE_RESEAL,
      reseal: (to) => ({ op: "claude_account_reseal", account, to }),
      put: (sealed) => ({ op: "claude_account_secret", account, set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      record,
    });
  const all = s.all(machines);
  const api = all.hubApi;
  if (api) {
    claude({ kind: "hub" }, api.sealedOn, api.endpoint, (m, fp) => {
      const now = s.hubApi();
      const on = now && holding(now.sealedOn, m, fp);
      if (now && on) s.putHubApi({ ...now, sealedOn: on });
    });
  }
  for (const [key, sub] of all.subscriptions) {
    const account = accountFromKey(key);
    if (account?.kind !== "person") continue;
    claude(account, sub.sealedOn, undefined, (m, fp) => {
      const now = s.subscription(key);
      const on = now && holding(now.sealedOn, m, fp);
      if (now && on) s.putSubscription(key, { ...now, sealedOn: on });
    });
  }
  const gemini = all.geminiKey;
  if (gemini) {
    const { endpoint } = gemini;
    out.push({
      what: "the team's Gemini key",
      on: gemini.sealedOn,
      takes: CAP_GEMINI_KEY,
      seals: CAP_SECRET_RESEAL,
      reseal: (to) => ({ op: "gemini_key_reseal", to }),
      put: (sealed) => ({ op: "gemini_key", set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      record: (m, fp) => {
        const now = s.geminiKey();
        const on = now && holding(now.sealedOn, m, fp);
        if (now && on) s.putGeminiKey({ ...now, sealedOn: on });
      },
    });
  }
  // Each person's own sign-in to a provider beside Claude (model_accounts), kept in a folder of theirs on each node. A
  // ChatGPT one only to a node that leaves its renewal to the workspace (../model_accounts/renew.ts).
  for (const provider of PROVIDERS) {
    const models = new ModelAccountStore(hub.db, provider);
    for (const [personId, { sub, pending }] of models.subscriptionsWithPending(machines)) {
      // Do not spread an uncertain grant or let a stale reseal clear its durable renewal owner.
      if (provider.renews && pending) continue;
      const call = { provider: provider.name, personId };
      out.push({
        what: `a ${provider.title} sign-in`,
        on: sub.sealedOn,
        takes: provider.spreadsWith,
        slot: personId.includes("."),
        seals: provider.spreadsWith,
        reseal: (to) => ({ op: "model_signin_reseal", ...call, to }),
        put: (sealed) => ({ op: "model_signin_secret", ...call, set: { sealed } }),
        record: (m, fp) => {
          const now = models.subscription(personId);
          const on = now && holding(now.sealedOn, m, fp);
          if (now && on && !models.pendingRenewal(personId)) models.putSubscription(personId, { ...now, sealedOn: on });
        },
      });
    }
  }
  const openai = all.openaiKey;
  if (openai) {
    const { endpoint } = openai;
    out.push({
      what: "the workspace's OpenAI key",
      on: openai.sealedOn,
      takes: CAP_OPENAI_KEY,
      seals: CAP_SECRET_RESEAL,
      reseal: (to) => ({ op: "openai_key_reseal", to }),
      put: (sealed) => ({ op: "openai_key", set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      record: (m, fp) => {
        const now = s.openaiKey();
        const on = now && holding(now.sealedOn, m, fp);
        if (now && on) s.putOpenaiKey({ ...now, sealedOn: on });
      },
    });
  }
  const xai = all.xaiKey;
  if (xai) {
    const { endpoint } = xai;
    out.push({
      what: "the workspace's xAI key",
      on: xai.sealedOn,
      takes: CAP_XAI_KEY,
      seals: CAP_XAI_KEY,
      reseal: (to) => ({ op: "xai_key_reseal", to }),
      put: (sealed) => ({ op: "xai_key", set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      record: (m, fp) => {
        const now = s.xaiKey();
        const on = now && holding(now.sealedOn, m, fp);
        if (now && on) s.putXaiKey({ ...now, sealedOn: on });
      },
    });
  }
  // Each added model endpoint's key (../connections), with the address it is only ever sent to.
  const added = connections(hub);
  for (const c of added.all()) {
    if (!c.hasKey) continue;
    out.push({
      what: `the key of the endpoint ${c.name}`,
      on: c.sealedOn,
      takes: CAP_CONNECTIONS,
      seals: CAP_CONNECTIONS,
      reseal: (to) => ({ op: "connection_key_reseal", connectionId: c.id, to }),
      put: (sealed) => ({ op: "connection_key", connectionId: c.id, set: { sealed, endpoint: c.address } }),
      record: (m, fp) => {
        const now = added.get(c.id);
        const on = now && now.address === c.address && holding(now.sealedOn, m, fp);
        if (on) added.putSealedOn(c.id, on);
      },
    });
  }
  // Each variable an admin gave a coding tool (../tool_options).
  const options = toolOptions(hub);
  for (const { tool, sealedOn } of options.all()) {
    for (const [name, on] of Object.entries(sealedOn)) {
      out.push({
        what: `the value of ${codingToolName(tool)}'s ${name}`,
        on,
        takes: CAP_TOOL_OPTIONS,
        seals: CAP_TOOL_OPTIONS,
        reseal: (to) => ({ op: "tool_variable_reseal", tool, name, to }),
        put: (sealed) => ({ op: "tool_variable", tool, name, set: { sealed } }),
        record: (m, fp) => {
          const now = holding(options.get(tool)?.sealedOn[name] ?? [], m, fp);
          if (now) options.putSealedOn(tool, name, now);
        },
      });
    }
  }
  for (const [personId, t] of allTokens(hub.db)) {
    out.push({
      what: "a 1Password token",
      on: t.sealedOn,
      takes: CAP_ONEPASSWORD,
      seals: CAP_SECRET_RESEAL,
      reseal: (to) => ({ op: "onepassword_token_reseal", personId, to }),
      put: (sealed) => ({ op: "onepassword_token", personId, sealed }),
      record: (m, fp) => {
        const now = token(hub.db, personId);
        const on = now && holding(now.sealedOn, m, fp);
        if (now && on) putToken(hub.db, personId, { ...now, sealedOn: on });
      },
    });
  }
  return out;
}

/** Brings one secret `machine` lacks to it, sealed by a machine holding it; throws why it couldn't. */
async function bring(hub: Hub, secret: Held, machine: string, to: string, startOffset = 0): Promise<void> {
  const want = secret.want ?? secret.on[0]!.fingerprint;
  const holders = secret.on.filter((x) => x.machineId !== machine && x.fingerprint === want && ready(hub, x.machineId, secret.seals));
  const problems: string[] = [];
  const n = holders.length;
  const offset = n > 1 ? startOffset % n : 0;
  for (let i = 0; i < n; i++) {
    const from = holders[(offset + i) % n]!.machineId;
    let sealed: unknown;
    try {
      sealed = (await sessionCall(hub, from, secret.reseal(to))).sealed;
    } catch (e) {
      problems.push(`${from}: ${(e as Error).message}`);
      continue;
    }
    if (typeof sealed !== "string") {
      problems.push(`${from} holds it no more`);
      continue;
    }
    const got = (await sessionCall(hub, machine, secret.put(sealed))).fingerprint;
    if (got !== want) throw new Error(`${machine} kept another value than ${from} sealed`);
    secret.record(machine, want);
    return;
  }
  throw new Error(problems.length > 0 ? problems.join("; ") : "no machine holding it is online");
}

/** Brings every secret to each agent machine that lacks one; quiet for a machine away or one nothing is missing on. */
async function bringAll(hub: Hub): Promise<void> {
  const allMachines = store(hub).machinesList();
  const targets = allMachines.filter((m) => m.agentsMac !== true && !!m.boxPubKey && linked(hub, m.machineId));
  if (targets.length === 0) return;
  const machineIds = new Set(allMachines.map((m) => m.machineId));
  const s = new ClaudeAccountStore(hub.db);
  const secrets = held(hub, s, machineIds);
  const work: { secret: Held; machineId: string; boxPubKey: string }[] = [];
  for (const m of targets) {
    for (const secret of secrets) {
      if (secret.on.length === 0 || secret.on.some((x) => x.machineId === m.machineId) || !nodeCan(hub, m.machineId, secret.takes)) continue;
      if (secret.slot && !nodeCan(hub, m.machineId, CAP_ACCOUNT_SLOTS)) continue;
      work.push({ secret, machineId: m.machineId, boxPubKey: m.boxPubKey! });
    }
  }
  let brought = false;
  await runPool(work, SPREAD_CONCURRENCY, async ({ secret, machineId, boxPubKey }, i) => {
    try {
      await bring(hub, secret, machineId, boxPubKey, i);
      brought = true;
    } catch (e) {
      console.warn(`${secret.what}: not on ${machineId} yet: ${(e as Error).message}`);
    }
  });
  // A sign-in or key now on a machine where work waited for one (its person's removed): that work goes on there.
  if (brought) signedInAgain(hub);
}

type SpreadQueue = { active: Promise<void>; pending?: Promise<void> };
const queues = new WeakMap<Hub, SpreadQueue>();

/** Brings the team's secrets to every machine lacking one, one pass at a time per hub; coalesces concurrent callers
 * into at most one queued follow-up pass so a burst of links doesn't repeat identical scans. */
export function spread(hub: Hub): Promise<void> {
  const q = queues.get(hub);
  if (!q) {
    const state: SpreadQueue = {
      active: bringAll(hub).finally(() => {
        if (queues.get(hub) === state && !state.pending) queues.delete(hub);
      }),
    };
    queues.set(hub, state);
    return state.active;
  }
  if (!q.pending) {
    const next = q.active
      .catch(() => {})
      .then(() => {
        q.pending = undefined;
        return bringAll(hub);
      })
      .finally(() => {
        if (queues.get(hub) === q && !q.pending) queues.delete(hub);
      });
    q.pending = next;
    q.active = next;
  }
  return q.pending;
}

/** Spreads the secrets whenever a machine's link is live: it may be one that joined since they were saved. Renews each
 * ChatGPT sign-in when it is due, at each sweep. */
export function start(hub: Hub): void {
  sweep(hub).register({ name: "chatgpt-renewals", run: () => renewSignins(hub) });
  link(hub).onLinked(({ machineId }) => {
    void executors(hub)
      .awaitLive(machineId, hub.shutdown.signal)
      .then(() => spread(hub))
      .catch(() => {});
  });
}
