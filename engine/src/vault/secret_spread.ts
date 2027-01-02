// The team's Gemini and OpenAI keys, those of the model endpoints it added, the values of the variables it gives its coding tools, each person's 1Password token and each person's own Google sign-in on a machine that
// joined after they were saved, with nobody saving them again (the hub's claude_accounts/spread.ts; the Claude accounts go by
// ./claude_runner.ts). The app
// seals each to the machines there are when it is saved; one that links later, a computer of the team's that runs
// agents (src/machines/own_runners.ts) or the hosted runner, would hold none.
//
// As a machine links, and after each save, a machine that holds the secret as it is now seals it to the newcomer's box
// key of its link now (`gemini_key_reseal`, `onepassword_token_reseal`; the hosted runner answers them too), and the
// service relays that box to the newcomer as a save would (`gemini_key` with the key's endpoint, `onepassword_token`),
// recording the newcomer once it answers the same fingerprint. The service passes each box through once and keeps only
// the fingerprint, never the value. A machine that links again gets it again whatever was recorded, as its home may be
// a fresh one under the same id.
//
// A person's Google or ChatGPT sign-in is kept sealed under the team's key (`hosted_model_signins`), made on fleetd's
// computers or brought there from the computer it was made on (./chatgpt_renew.ts): the
// service seals it to each computer of the team's itself, as a machine holding it would (`model_signin_secret`), so
// their work on the team's own computers runs on it as on fleetd's. One sign-in per provider covers every place. A
// ChatGPT one goes only to a node that leaves its renewal to the workspace (CAP_CODEX), as its renewal
// works once: ./chatgpt_renew.ts renews it in one place and this pass brings the renewed one to the others.
//
// No key or token is logged, returned or kept; a pass that fails says so in the log and the next link tries again.
import { signinAccess } from "fleetd/box/grok";
import type { ClaudeSealedOn, KnownModelProvider, ModelSubscription, OnePasswordToken, PersonId } from "fleetd/contracts";
import { CAP_ACCOUNT_SLOTS, CAP_CONNECTIONS, CAP_GEMINI_KEY, CAP_GROK_SIGNIN, CAP_MODEL_ACCOUNTS, CAP_CODEX, CAP_ONEPASSWORD, CAP_OPENAI_KEY, CAP_XAI_KEY, CAP_SECRET_RESEAL, CAP_TOOL_OPTIONS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { codingToolName, type CodingToolId } from "fleetd/shared/tool_options";
import { failure, outsideJob, type Service, type Tx } from "../area.ts";
import { machineBoxKey, machineLink } from "../link/rows.ts";
import { connection, connections, forgotten, putSealedOn } from "../projects/connections.ts";
import { GROK_RENEW_JOB, grokRenewalDue, signinPrint } from "./kept_signins.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { machineSignins } from "../plugs/own.ts";
import * as options from "../projects/tool_options.ts";
import { ensureRenewals } from "./chatgpt_renew.ts";
import * as accounts from "./claude_accounts.ts";
import { putSubscription, subscription } from "./model_accounts.ts";
import { sessionCall } from "./node.ts";
import { type On, onePass, want, where, within } from "./passes.ts";
import { putToken, token } from "./onepassword.ts";
import { bringOptions } from "./tool_options.ts";
import { open, sealTo } from "./team_keys.ts";

type Call = { op: string } & Record<string, unknown>;

/** `m` has the value but the older address, and no other machine could seal it the value again: the call that gives it
 * the address saved now, and what records that. */
type Readdress = { call: Call; record: Held["record"] };

/** One secret the team keeps on machines, and how it moves to one more. */
export type Held = {
  what: string;
  on: ClaudeSealedOn[];
  /** What a machine says it can do to take it. */
  takes: string;
  slot?: boolean;
  /** What one that holds it says it can do to seal it on: CAP_SECRET_RESEAL when not given. */
  seals?: string;
  reseal: (to: string) => Call;
  /** The save that puts a box on a machine, with the key's endpoint. */
  put: (sealed: string) => Call;
  /** Records machine `m` as holding it at `fingerprint`, while that is still its value. "again": it was replaced since;
   * "gone": it was removed since, and `m` is told to forget it. */
  record: (tx: Tx, m: string, fingerprint: string) => Promise<void | "again" | "gone" | Readdress>;
  /** Whether it is still as this pass read it, asked just before it is sent: an older one sent after a save could
   * replace the only newer one there is. */
  current?: (tx: Tx) => Promise<boolean>;
  /** Machine `m` answered another value than the one brought: a save not written yet reached it first, and this put its
   * older address beside that save's value. `m` no longer counts as holding it, which that save notices (`relaySaved`).
   * "again": the save is in the row already. */
  other?: (tx: Tx, m: string) => Promise<"again" | void>;
  forget?: { call: Call; done: (tx: Tx, m: string) => Promise<"again" | "gone"> };
  /** A secret the service keeps itself: sealed by it to `to`, with no machine asked; none once it is gone. */
  sealFor?: (tx: Tx, to: string) => Promise<string | undefined>;
  /** The machine it is made on, never brought there. */
  home?: string;
};

export const renewGrok = outsideJob(async (run, job) => {
  const { person, from } = job.data as { person: string; from: string };
  if (!await grokRenewalDue(run.service, run.team, person, from)) return;
  await sessionCall(run, RUNNER_ID, { op: "model_signin_renew", provider: "xai", personId: person, renew: true });
  await spreadSecrets(run);
}, { key: job => `${GROK_RENEW_JOB}:${(job.data as { person: string }).person}` });

/** `on` with `m` holding the value at `fingerprint`, while it is still the value held there; else undefined. */
export const holding = (on: ClaudeSealedOn[], m: string, fingerprint: string) =>
  on.some((x) => x.fingerprint === fingerprint)
    ? [...on.filter((x) => x.machineId !== m), { machineId: m, fingerprint }].sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0))
    : undefined;

/** What a machine says it can do to be brought a person's sign-in with the provider: a ChatGPT one only to a node that
 * leaves its renewal to the workspace (./chatgpt_renew.ts), as the hub brings it. */
const SIGNIN_TAKES: Record<KnownModelProvider, string> = { google: CAP_MODEL_ACCOUNTS, openai: CAP_CODEX, xai: CAP_GROK_SIGNIN };
const SIGNIN_WORDS: Record<KnownModelProvider, string> = { google: "a Google sign-in", openai: "a ChatGPT sign-in", xai: "a Grok sign-in" };

/** A person's sign-in with the provider as fleetd's computers keep it, opened, with its fingerprint as a node tells
 * it; none when it is gone or isn't the provider's program's. The caller zeroes `file`. */
async function signinOf(tx: Tx, service: Service, provider: KnownModelProvider, personId: PersonId, lock = false): Promise<{ file: Uint8Array; print: string } | undefined> {
  const [row] = await tx<{ sealed: Uint8Array }[]>`select sealed from hosted_model_signins where provider = ${provider} and person_id = ${personId}
    and (provider <> 'openai' or renewing is null or (renewing not like 'node:%' and renewing not like 'service:%')) ${lock ? tx`for share` : tx``}`;
  return row && openedSignin(tx, service, provider, row.sealed);
}

async function openedSignin(tx: Tx, service: Service, provider: KnownModelProvider, sealed: Uint8Array) {
  const file = await open({ tx, service }, new Uint8Array(sealed));
  if (!file) return undefined;
  const print = signinPrint(file, provider);
  if (print === undefined) {
    file.fill(0);
    return undefined;
  }
  if (provider !== "xai") return { file, print };
  try {
    return { file: new TextEncoder().encode(signinAccess(new TextDecoder().decode(file))), print };
  } finally {
    file.fill(0);
  }
}

/** The value of a variable the team gives a coding tool. */
const variableHeld = (tool: CodingToolId, name: string, on: ClaudeSealedOn[]): Held => ({
  what: `the value of ${codingToolName(tool)}'s ${name}`,
  on,
  takes: CAP_TOOL_OPTIONS,
  reseal: (to) => ({ op: "tool_variable_reseal", tool, name, to }),
  put: (sealed) => ({ op: "tool_variable", tool, name, set: { sealed } }),
  forget: { call: { op: "tool_variable", tool, name }, done: async (tx, m) => ((await options.forgotten(tx, tool, name, m)) ? "again" : "gone") },
  record: async (tx, m, fingerprint) => {
    const now = await options.toolOption(tx, tool, true);
    const on = now?.sealedOn[name] && holding(now.sealedOn[name], m, fingerprint);
    if (!now || !on) return (await options.forgotten(tx, tool, name, m)) ? "again" : "gone";
    await options.putSealedOn(tx, now, name, on);
  },
});

/** What a team key's machines are recorded with (`op`: the call that keeps it), for the key as this pass read it (`was`). */
const keyRecord = <T extends { endpoint?: string; sealedOn: ClaudeSealedOn[] }>(
  read: (tx: Tx, lock?: boolean) => Promise<T | undefined>,
  put: (tx: Tx, key: T) => Promise<void>,
  was: T,
  op?: string,
): Pick<Held, "record" | "other" | "current"> => {
  // Written even when that changes nothing: a save under way sees by it that `m` was sent something (`relaySaved`).
  const drop = async (tx: Tx, now: T, m: string) => {
    const rest = now.sealedOn.filter((x) => x.machineId !== m);
    await put(tx, rest.length > 0 ? { ...now, sealedOn: rest } : now);
  };
  return {
    record: async (tx, m, fingerprint) => {
      const now = await read(tx, true);
      if (!now) return "gone";
      const on = holding(now.sealedOn, m, fingerprint);
      if (on && now.endpoint === was.endpoint) return await put(tx, { ...now, sealedOn: on });
      await drop(tx, now, m);
      if (!on || !op || now.sealedOn.some((x) => x.machineId !== m)) return "again";
      const { endpoint } = now;
      return { call: { op, set: endpoint !== undefined ? { endpoint } : {} }, record: keyRecord(read, put, now, op).record };
    },
    current: async (tx) => {
      const now = await read(tx);
      return now !== undefined && now.endpoint === was.endpoint && now.sealedOn.some((x) => x.fingerprint === was.sealedOn[0]!.fingerprint);
    },
    other: async (tx, m) => {
      const now = await read(tx, true);
      if (!now) return;
      await drop(tx, now, m);
      if (now.endpoint !== was.endpoint || !holding(now.sealedOn, m, was.sealedOn[0]!.fingerprint)) return "again";
    },
  };
};

async function heldAll(tx: Tx, service: Service): Promise<Held[]> {
  const out: Held[] = [];
  const gemini = await accounts.geminiKey(tx);
  if (gemini && gemini.sealedOn.length > 0) {
    const { endpoint } = gemini;
    out.push({
      what: "the team's Gemini key",
      on: gemini.sealedOn,
      takes: CAP_GEMINI_KEY,
      reseal: (to) => ({ op: "gemini_key_reseal", to }),
      put: (sealed) => ({ op: "gemini_key", set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      ...keyRecord(accounts.geminiKey, accounts.putGeminiKey, gemini, "gemini_key"),
    });
  }
  const xai = await accounts.xaiKey(tx);
  if (xai?.sealedOn.length) {
    const { endpoint } = xai;
    out.push({
      what: "the team's xAI key",
      on: xai.sealedOn,
      takes: CAP_XAI_KEY,
      reseal: (to) => ({ op: "xai_key_reseal", to }),
      put: (sealed) => ({ op: "xai_key", set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      ...keyRecord(accounts.xaiKey, accounts.putXaiKey, xai, "xai_key"),
    });
  }
  const openai = await accounts.openaiKey(tx);
  if (openai && openai.sealedOn.length > 0) {
    const { endpoint } = openai;
    out.push({
      what: "the team's OpenAI key",
      on: openai.sealedOn,
      takes: CAP_OPENAI_KEY,
      reseal: (to) => ({ op: "openai_key_reseal", to }),
      put: (sealed) => ({ op: "openai_key", set: { sealed, ...(endpoint !== undefined ? { endpoint } : {}) } }),
      ...keyRecord(accounts.openaiKey, accounts.putOpenaiKey, openai, "openai_key"),
    });
  }
  for (const { id, name, address, sealedOn } of await connections(tx)) {
    if (sealedOn.length === 0) continue;
    out.push({
      what: `the key of ${name}`,
      on: sealedOn,
      takes: CAP_CONNECTIONS,
      reseal: (to) => ({ op: "connection_key_reseal", connectionId: id, to }),
      put: (sealed) => ({ op: "connection_key", connectionId: id, set: { sealed, endpoint: address } }),
      forget: { call: { op: "connection_key", connectionId: id }, done: async (tx, m) => ((await forgotten(tx, id, [m])) ? "again" : "gone") },
      record: async (tx, m, fingerprint) => {
        const now = await connection(tx, id, true);
        const on = now?.address === address ? holding(now.sealedOn, m, fingerprint) : undefined;
        // Replaced meanwhile, and this older one may have come after it: the machine is brought the one saved now.
        if (!on) return (await forgotten(tx, id, [m])) ? "again" : "gone";
        await putSealedOn(tx, id, on);
      },
    });
  }
  for (const { tool, sealedOn } of await options.toolOptions(tx)) {
    for (const [name, on] of Object.entries(sealedOn)) if (on.length > 0) out.push(variableHeld(tool, name, on));
  }
  for (const { person_id: personId } of await tx<{ person_id: PersonId }[]>`select person_id from onepassword_tokens order by person_id collate "C"`) {
    const t = await token(tx, personId);
    if (!t || t.sealedOn.length === 0) continue;
    out.push({
      what: "a 1Password token",
      on: t.sealedOn,
      takes: CAP_ONEPASSWORD,
      reseal: (to) => ({ op: "onepassword_token_reseal", personId, to }),
      put: (sealed) => ({ op: "onepassword_token", personId, sealed }),
      // As a team key, with no address.
      ...keyRecord<OnePasswordToken & { endpoint?: string }>((tx, lock) => token(tx, personId, lock), (tx, now) => putToken(tx, personId, now), t),
    });
  }
  // Made and kept on the team's own machines alone: each goes from one that has it to the others.
  out.push(...((await machineSignins()?.held(tx)) ?? []));
  for (const provider of ["google", "openai", "xai"] as const) {
    const signins = await tx<{ account: PersonId; data: ModelSubscription; sealed: Uint8Array }[]>`
      select a.account, a.data, s.sealed from model_accounts a
      join hosted_model_signins s on s.team_id = a.team_id and s.provider = a.provider and s.person_id = a.account
      where a.provider = ${provider} and (s.provider <> 'openai' or s.renewing is null or (s.renewing not like 'node:%' and s.renewing not like 'service:%'))
      order by a.slot_added nulls first, a.account collate "C"`;
    for (const { account: personId, data: sub, sealed } of signins) {
      const now = await openedSignin(tx, service, provider, sealed);
      if (!now) continue;
      now.file.fill(0);
      // fleetd's computers hold the one kept, whatever print a sign-in from before this was recorded with.
      const on = [{ machineId: RUNNER_ID, fingerprint: now.print }, ...sub.sealedOn.filter((x) => x.machineId !== RUNNER_ID)];
      out.push({
        what: SIGNIN_WORDS[provider],
        on,
        takes: SIGNIN_TAKES[provider],
        slot: personId.includes("."),
        home: RUNNER_ID,
        reseal: (to) => ({ op: "model_signin_reseal", provider, personId, to }),
        put: (sealed) => ({ op: "model_signin_secret", provider, personId, set: { sealed } }),
        sealFor: async (tx, to) => {
          const held = await signinOf(tx, service, provider, personId);
          if (!held) return undefined;
          try {
            return Buffer.from(sealTo(new Uint8Array(Buffer.from(to, "base64")), held.file)).toString("base64");
          } finally {
            held.file.fill(0);
          }
        },
        record: async (tx, m, fingerprint) => {
          const held = await signinOf(tx, service, provider, personId, true);
          held?.file.fill(0);
          if (held?.print !== fingerprint) return;
          const sub = await subscription(tx, provider, personId, true);
          if (!sub) return;
          const sealedOn = [...sub.sealedOn.filter((x) => x.machineId !== m && x.machineId !== RUNNER_ID), { machineId: RUNNER_ID, fingerprint }, { machineId: m, fingerprint }];
          await putSubscription(tx, provider, personId, { ...sub, sealedOn: sealedOn.sort((a, b) => (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0)) });
        },
      });
    }
  }
  return out;
}

/** The machines that hold the secret as it is now and can seal it again: linked, and new enough. */
async function holders(tx: Tx, h: Held, but: string): Promise<string[]> {
  const out: string[] = [];
  for (const { machineId, fingerprint } of h.on) {
    if (machineId === but || fingerprint !== want(h)) continue;
    const link = await machineLink(tx, machineId);
    if (link?.linked && link.capabilities.includes(h.seals ?? CAP_SECRET_RESEAL)) out.push(machineId);
  }
  return out;
}

/** Brings the secret to machine `m`, sealed by a machine that holds it; throws why it couldn't. */
async function bring(o: On, h: Held, m: string): Promise<void> {
  const fingerprint = want(h)!;
  if (h.sealFor) {
    const sealed = await within(o, async (tx) => {
      const to = await machineBoxKey(tx, m);
      if (!to) throw new Error(`${where(m)} gave no key to seal it to`);
      return h.sealFor!(tx, to);
    });
    if (sealed === undefined) throw new Error("it is gone");
    const got = (await sessionCall(o, m, h.put(sealed))).fingerprint;
    if (got !== fingerprint) throw new Error(`${where(m)} kept another value than the one kept for it`);
    await within(o, (tx) => h.record(tx, m, fingerprint));
    console.info(`secrets: ${h.what} reached ${where(m)}`);
    return;
  }
  const { to, from } = await within(o, async (tx) => ({ to: await machineBoxKey(tx, m), from: await holders(tx, h, m) }));
  if (!to) throw new Error(`${where(m)} gave no key to seal it to`);
  const problems: string[] = [];
  for (const holder of from) {
    let sealed: unknown;
    try {
      sealed = (await sessionCall(o, holder, h.reseal(to))).sealed;
    } catch (e) {
      problems.push(`${where(holder)}: ${failure(e)}`);
      continue;
    }
    if (typeof sealed !== "string") {
      problems.push(`${where(holder)} holds it no more`);
      continue;
    }
    if (h.current && !(await within(o, h.current))) return void spreadSecrets(o);
    const got = (await sessionCall(o, m, h.put(sealed))).fingerprint;
    if (got !== fingerprint) {
      if (h.other && (await within(o, (tx) => h.other!(tx, m))) === "again") return void spreadSecrets(o);
      throw new Error(`${where(m)} kept another value than ${where(holder)} sealed`);
    }
    const record = () => within(o, (tx) => h.record(tx, m, fingerprint));
    let now = await record();
    while (typeof now === "object") {
      const next = now;
      await sessionCall(o, m, next.call);
      now = await within(o, (tx) => next.record(tx, m, fingerprint));
    }
    if (now === "gone" && h.forget) {
      await sessionCall(o, m, h.forget.call);
      now = await within(o, (tx) => h.forget!.done(tx, m));
    }
    if (now === "again") return void spreadSecrets(o);
    if (now === "gone") return;
    console.info(`secrets: ${h.what} reached ${where(m)}, sealed by ${where(holder)}`);
    return;
  }
  throw new Error(problems.length > 0 ? problems.join("; ") : "no machine holding it is online");
}

/** One pass: each secret brought to the team's machines that lack it, and to `linked` (just linked) again. A coding tool's
 * flags and variables' names go before the values: a machine forgets a value no name of which it was brought. */
async function pass(o: On, linked: string | undefined, first: () => Promise<void> = async () => {
  if (linked !== undefined && linked !== RUNNER_ID) for (const problem of await bringOptions(o, linked)) console.warn(`tool options: ${problem}`);
}): Promise<void> {
  await first();
  const { all, machines } = await within(o, async (tx) => {
    const machines: { id: string; caps: readonly string[] }[] = [];
    for (const m of [...(await ownRunners(tx)), RUNNER_ID]) {
      const l = await machineLink(tx, m);
      if (l?.linked) machines.push({ id: m, caps: l.capabilities });
    }
    // Each ChatGPT sign-in is renewed in one place and brought on from there (./chatgpt_renew.ts).
    await ensureRenewals(tx);
    return { all: await heldAll(tx, o.service), machines };
  });
  for (const h of all) {
    for (const { id, caps } of machines) {
      if (!caps.includes(h.takes) || (h.slot && !caps.includes(CAP_ACCOUNT_SLOTS)) || id === h.home) continue;
      // Nobody else has it to bring.
      if (h.on.every((x) => x.machineId === id)) continue;
      if (id !== linked && h.on.some((x) => x.machineId === id && x.fingerprint === want(h))) continue;
      try {
        await bring(o, h, id);
      } catch (e) {
        console.warn(`secrets: ${h.what} isn't on ${where(id)} yet: ${failure(e)}`);
      }
    }
  }
}

const inTurn = onePass("secrets");

/**
 * Brings the team's Gemini key, 1Password tokens and each person's Google and ChatGPT sign-ins to its machines that lack them, off the caller's way: as `linked`
 * (a machine of the team's, or the runner) links, or after a save. `first` runs before it, after the pass under way.
 * Resolves when this pass is done; it never throws.
 */
export const spreadSecrets = (o: On, linked?: string, first?: () => Promise<void>): Promise<void> => inTurn(o, () => pass(o, linked, first));
