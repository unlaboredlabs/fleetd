// The model account tools by provider (the hub's model_accounts/tools.ts), as Claude's are (./claude_tools.ts):
// model_accounts_get for everyone; a person's own model_choice_set, model_signin and model_signin_remove
// (./model_accounts.ts PROVIDERS).
//
// A sign-in is made on fleetd's computers, on one of its own that runs no agent, reached as any node's `model_signin`
// session call: the first call answers the provider's link, the second passes what the person's browser came back with
// to it there (Google's code; for ChatGPT, the address the browser ended on). The sign-in is kept sealed under the
// team's key as the caller's alone, and sealed on to each computer of the team's too (./secret_spread.ts), so their
// work there runs on it: one sign-in per provider covers every place; removed, those forget it. A ChatGPT one goes only
// to a node that leaves its renewal to the workspace, which renews it in one place (./chatgpt_renew.ts), as its renewal
// works once. An older app may still sign in with ChatGPT on a computer of the team's (`machineId`): the machine the
// code goes to is kept in `model_signin_on` while it waits, as any instance may take the code, and the sign-in made
// there is brought to fleetd's computers and on to the others the same way. The team's key stays gemini_key_set's
// (./gemini_tools.ts) or openai_key_set's (./openai_tools.ts), and the members' switch claude_settings_set's: one
// switch for every provider.
//
// A team that runs fleetd on its own computers alone answers `machineSignins` (src/plugs/own.ts): a sign-in with any
// provider is made on the computer that answer picks, kept there, and brought to the team's others from there.
import type { KnownModelProvider, Person, PersonModel } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { accountKey } from "fleetd/hub/claude_accounts/setup";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import { CAP_CODEX } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { type Area, type Caller, eventsFirst, failure, isHuman, outside, type Tx } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import { machineLink } from "../link/area.ts";
import { BEAT_MS } from "../liveness.ts";
import { lacking } from "../machines/node_requires.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { machineSignins } from "../plugs/own.ts";
import { grokSigninChanged } from "../projects/models.ts";
import { resumeLater } from "../projects/intro.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { signinsChanged } from "../tasks/signed_out.ts";
import { forgetSecret, RUNS_ON_GONE, whoseForLead } from "./claude_accounts.ts";
import { reconnected } from "../tasks/usage/usage.ts";
import * as slots from "./account_slots.ts";
import { type Out, person, within } from "./claude_tools.ts";
import { renewSoon } from "./chatgpt_renew.ts";
import { remove } from "./kept_signins.ts";
import { byMachine, isProvider, personModel, putSubscription, setup, setupWithPeople, signinSecret, subscription } from "./model_accounts.ts";
import { away, nodeCall, sessionCall } from "./node.ts";
import { spreadSecrets } from "./secret_spread.ts";

/** Each provider's sign-in as the tools say it. */
const SIGNIN: Record<KnownModelProvider, { page: string; back: string; mine: string }> = {
  google: { page: "sign in with Google", back: "the code the page shows", mine: "your Google sign-in" },
  xai: { page: "sign in with your Grok subscription", back: '"finish"', mine: "your Grok subscription" },
  openai: {
    page: "sign in to ChatGPT",
    back: "the whole address your browser ends on (a page that doesn't load, starting http://127.0.0.1:1455/ or http://localhost:1455/)",
    mine: "your ChatGPT sign-in",
  },
};

const STARTED_NEXT = "Agents started from now on run this way; a running agent keeps the account it started on.";

function provider(p: unknown): KnownModelProvider {
  if (!isProvider(p)) throw new ToolError("invalid", "provider must be one of: google, openai, xai.");
  return p;
}

async function me(tx: Tx, caller: Caller): Promise<Person> {
  const p = await person(tx, caller);
  if (!p) throw new ToolError("forbidden", "Only a person signs in with their own account, from one of their own devices.", "Open Settings › AI & models in the app.");
  return p;
}

async function startGrok(out: Out, personId: string, pending: slots.Pending, linkId?: number) {
  const call = { op: "model_signin", provider: "xai", personId: pending.slot };
  const deadline = performance.now() + slots.LOGIN.startMs;
  const ask = async () => {
    try {
      return await nodeCall(out.service, out.team, RUNNER_ID, "read", call, deadline - performance.now() + 2_000);
    } catch (error) {
      if (!away(error)) throw fromExecutor(error);
      if (performance.now() >= deadline) throw new ToolError("failed", "Grok Build's sign-in link didn't arrive in time. Try again.");
    }
  };
  const first = await ask();
  if (first) return first;
  const until = Math.min(deadline, performance.now() + 3 * BEAT_MS);
  while (performance.now() < until) {
    await Bun.sleep(500);
    const ready = await within(out, async (tx) => {
      const link = await machineLink(tx, RUNNER_ID);
      if (!link?.linked || link.linkId === linkId) return false;
      const current = await slots.waiting(tx, "xai", personId, out.clock.now());
      if (current?.attempt !== pending.attempt || current.slot !== pending.slot) throw new ToolError("invalid", "This Grok sign-in has ended or been replaced. Start it again.");
      return true;
    });
    if (!ready) continue;
    if (performance.now() >= deadline) break;
    const retry = await ask();
    if (retry) return retry;
    break;
  }
  throw new ToolError("failed", "The connection to the cloud server was lost during Grok Build sign-in. The server may have restarted. Try again.");
}

export const tools: NonNullable<Area["tools"]> = labelled(REMOVED, ["model_signin_remove"], {
  model_accounts_get: async ({ tx, caller }, input) => {
    const p = provider(input.provider);
    const { setup: s, people } = await setupWithPeople(tx, p);
    const who = isHuman(caller) && caller.person !== undefined ? people.find((x) => x.personId === caller.person?.personId) : undefined;
    return {
      provider: p,
      ...(s.hubApi !== undefined ? { hubApi: s.hubApi } : {}),
      leadsRunOn: s.runsOn(whoseForLead()),
      settings: s.settings,
      ...(who ? { me: s.person(who) as PersonModel } : {}),
    };
  },

  // Runs on went with Settings › AI: an older app still sends it, and nothing is kept (the hub's).
  model_choice_set: async ({ tx, caller }, input) => {
    const p = provider(input.provider);
    const who = await me(tx, caller);
    return { me: await personModel(tx, p, who), next: RUNS_ON_GONE };
  },

  model_signin: outside<"model_signin">(async (out, input) => {
    const p = provider(input.provider);
    const code = input.code?.trim();
    const cancel = p === "xai" && code === "cancel";
    const attempt = p === "xai" ? input.attemptId?.toLowerCase() : undefined;
    if (p === "xai" && (!attempt || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(attempt))) throw new ToolError("invalid", "Start the Grok sign-in with a new attemptId (UUID) and use it until sign-in finishes.");
    if (p === "xai" && code !== undefined && code !== "finish" && !cancel) throw new ToolError("invalid", "Finish the Grok sign-in in your browser. No code is needed.");
    if (code === "") throw new ToolError("invalid", `The code is empty: paste ${SIGNIN[p].back}.`);
    const now = out.clock.now();
    const own = machineSignins();
    // The machine it is made on: fleetd's computers, or for ChatGPT a computer of the team's the person asked for. Its
    // code goes to the machine its link came from, kept with the waiting sign-in whichever instance the code reaches.
    const target = await within(out, async (tx) => {
      const who = await me(tx, out.caller);
      if (p === "xai" && code === undefined) await tx`select 1 from people where person_id = ${who.personId} for update`;
      let pending = await slots.waiting(tx, p, who.personId, now, code === undefined || cancel);
      if (cancel && pending?.attempt !== attempt) return;
      if (p === "xai" && code !== undefined && pending?.attempt !== attempt) throw new ToolError("invalid", "This Grok sign-in has ended or been replaced. Start it again.");
      if (p === "xai" && pending && pending.attempt === attempt && !(own && code === undefined)) {
        if (own && !cancel) await own.waits(tx, p, pending.machine);
        return { who, pending, before: own ? (await subscription(tx, p, pending.slot))?.sealedOn ?? [] : [] };
      }
      if (code !== undefined && !pending) throw new ToolError("invalid", "No sign-in is waiting for a code. Start the sign-in again.");
      const current = await setup(tx, p);
      const m = code !== undefined ? pending?.machine ?? RUNNER_ID : await (own ? own.starts(tx, p, current, who.personId, input) : machineAsked(tx, p, input.machineId));
      const repeat = pending?.machine === m && !current.accountsOf(who.personId).length && !input.add;
      const slot = code === undefined && !repeat ? await slots.connect(tx, current, who.personId, input, [m]) : pending?.slot ?? who.personId;
      let linkId: number | undefined;
      if (m === RUNNER_ID) {
        const link = await machineLink(tx, RUNNER_ID);
        if (!link?.linked) throw new ToolError("machine_offline", "fleetd's computers aren't connected right now.", "Try again in a minute.");
        linkId = link.linkId;
      } else {
        await (own ? own.waits(tx, p, m) : signinSecret(p, slot).ready(tx, m));
      }
      const replaced = pending;
      if (code === undefined) {
        const link = p === "openai" ? await machineLink(tx, m) : undefined;
        if (p === "openai" && (!link || lacking(CAP_CODEX, link)))
          throw new ToolError("invalid", "This machine needs a fleetd update to sign in with ChatGPT.", "Update fleetd on the machine, then try again.");
        pending = await slots.begin(tx, p, who.personId, m, slot, now + slots.LOGIN.waitMs, attempt);
      }
      return { who, pending: pending ?? { machine: m, slot, attempt: null }, replaced, linkId, before: (await subscription(tx, p, slot))?.sealedOn ?? [] };
    });
    if (!target) return { next: "Sign-in cancelled." };
    const { who, pending, before } = target;
    const { machine: m, slot } = pending;
    // A Grok sign-in asks its page again and again until it is approved: the one this replaces ends where it runs.
    if (own && p === "xai" && code === undefined && target.replaced) {
      const { machine, slot } = target.replaced;
      await sessionCall(out, machine, { op: "model_signin", provider: p, personId: slot, code: "cancel" }).catch((e: unknown) => console.warn(`a ${p} sign-in not ended on ${machine}: ${failure(e)}`));
    }
    const answer = p === "xai" && m === RUNNER_ID && code === undefined
      ? await startGrok(out, who.personId, pending, target.linkId)
      : await sessionCall(out, m, { op: "model_signin", provider: p, personId: slot, ...(code !== undefined ? { code: attempt && m === RUNNER_ID ? `${code}:${attempt}` : code } : {}) }).catch((e: unknown) => {
          // Cancelled with its machine away: there is nothing to finish there any more.
          if (!own || !cancel) throw e;
          return {} as Record<string, unknown>;
        });
    if (cancel) {
      await within(out, (tx) => tx`delete from model_signin_on where provider = ${p} and person_id = ${who.personId} and attempt is not distinct from ${pending.attempt}`);
      return { next: "Sign-in cancelled." };
    }
    const loginUrl = typeof answer.loginUrl === "string" ? answer.loginUrl : undefined;
    const signedIn = typeof answer.signedIn === "string" ? answer.signedIn : undefined;
    const fingerprint = typeof answer.fingerprint === "string" ? answer.fingerprint : undefined;
    if (loginUrl !== undefined && (code === undefined || p === "xai")) {
      return { loginUrl, next: `Open loginUrl and ${SIGNIN[p].page}; then call model_signin again with ${SIGNIN[p].back} as code. The sign-in waits 10 minutes.` };
    }
    const where = m === RUNNER_ID ? "fleetd's computers" : m;
    if (signedIn === undefined || (m !== RUNNER_ID && fingerprint === undefined)) throw new ToolError("failed", `${where} didn't sign in.`, "Try again: each sign-in works once.");
    const { mine, gone } = await within(out, async (tx) => {
      await eventsFirst(tx);
      await slots.completed(tx, p, who.personId, pending);
      // fleetd's computers kept theirs as they signed in (./kept_signins.ts `keep`); a computer of the team's
      // keeps its own, recorded here. Copies of this very sign-in elsewhere stay; another sign-in gives way to this one.
      let was: Awaited<ReturnType<typeof subscription>>;
      if (m !== RUNNER_ID && fingerprint !== undefined) {
        await tx`select 1 from hosted_model_signins where provider = ${p} and person_id = ${slot} for update`;
        was = await subscription(tx, p, slot, true);
        const same = was?.sealedOn.filter((x) => x.machineId !== m && x.fingerprint === fingerprint) ?? [];
        if (was?.sealedOn.some((x) => x.machineId === RUNNER_ID && x.fingerprint !== fingerprint)) await dropKept(tx, p, slot);
        const unchanged = was?.sealedOn.some(seal => seal.fingerprint === fingerprint);
        await putSubscription(tx, p, slot, {
          connectedAt: unchanged && was ? was.connectedAt : isoMs(out.clock.now()),
          plan: signedIn,
          sealedOn: [...same, { machineId: m, fingerprint }].sort(byMachine),
        });
        if (!unchanged) await reconnected({ ...out, tx }, `${p}:${slot}`);
      }
      // Made on a computer of the team's: brought to fleetd's computers, and from there to the others, at once.
      if (m !== RUNNER_ID && p === "openai" && !own) await renewSoon(tx);
      const after = (await subscription(tx, p, slot))?.sealedOn.map((x) => x.machineId) ?? [];
      // A new bot's intro held for want of a working model starts now (src/projects/intro.ts), and a task waiting for
      // a sign-in goes on (src/tasks/signed_out.ts).
      await resumeLater(tx);
      await signinsChanged(tx);
      // fleetd's computers' own sign-in had those forget theirs as it was kept.
      const prior = new Set([...before, ...(was?.sealedOn ?? [])].map((x) => x.machineId));
      const gone = m === RUNNER_ID ? [] : [...prior].filter((x) => x !== RUNNER_ID && x !== m && !after.includes(x));
      return { mine: await personModel(tx, p, who), gone };
    });
    if (p === "xai") grokSigninChanged(out.service, out.team, slot);
    // The team's computers that held another sign-in forget it; the new one goes on to them all, off the caller's way.
    await forgetSecret(out, signinSecret(p, slot), gone, `${who.personId}'s ${p} sign-in`);
    // A lead this sign-in's refusal stopped carries on with the new one.
    void spreadSecrets(out).finally(() => signedInAgain(out));
    if (own) return { signedIn, me: mine, next: STARTED_NEXT };
    return { signedIn, me: mine, next: `${STARTED_NEXT} Your work on ${where} runs on ${SIGNIN[p].mine} when you pick it.` };
  }),

  model_signin_remove: outside<"model_signin_remove">(async (out, input) => {
    const p = provider(input.provider);
    const { who, slot, held, mine } = await within(out, async (tx) => {
      await eventsFirst(tx);
      const who = await me(tx, out.caller);
      const slot = accountKey(slots.named(await setup(tx, p), who.personId, input.accountId));
      const [waited] = await tx<{ machine: string }[]>`delete from model_signin_on where provider = ${p} and person_id = ${who.personId} and coalesce(account,person_id) = ${slot} returning machine_id as machine`;
      await tx`select 1 from hosted_model_signins where provider = ${p} and person_id = ${slot} for update`;
      const sub = await subscription(tx, p, slot, true);
      const held = new Set(sub?.sealedOn.map((x) => x.machineId).filter((m) => m !== RUNNER_ID));
      await remove(tx, p, slot);
      const own = machineSignins();
      // One waiting on a machine that never held the old one ends there too.
      if (own && waited) held.add(waited.machine);
      if (own && sub) await own.removed(tx, out.clock.now(), p, who);
      return { who, slot, held: [...held], mine: await personModel(tx, p, who) };
    });
    // The team's computers it was sealed on forget it too; one offline keeps it unused.
    if (p === "xai") grokSigninChanged(out.service, out.team, slot);
    await forgetSecret(out, signinSecret(p, slot), held, `${who.personId}'s ${p} sign-in`);
    void signedInAgain(out);
    return { me: mine, next: mine.accounts?.length ? "Your other sign-ins stay connected." : "Your work runs on the workspace's key from your next start, if you may use it; else it waits for you to sign in again." };
  }),
});

/** The machine a sign-in starts on: fleetd's computers, unless an older app asked for a computer of the team's that
 * runs agents. Only a ChatGPT sign-in is made on another machine there: either goes on to the others from fleetd's
 * computers (./secret_spread.ts). */
async function machineAsked(tx: Tx, p: KnownModelProvider, asked: unknown): Promise<string> {
  if (asked === undefined || asked === null || asked === RUNNER_ID || p !== "openai") return RUNNER_ID;
  if (typeof asked !== "string" || !(await ownRunners(tx)).includes(asked)) throw new ToolError("invalid", `${String(asked)} isn't a computer agents run on in this workspace.`);
  return asked;
}

async function dropKept(tx: Tx, p: KnownModelProvider, personId: string): Promise<void> {
  await tx`delete from hosted_model_signins where provider = ${p} and person_id = ${personId}`;
}
