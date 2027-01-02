// Settings › AI & models' added endpoints (the hub's hub/connections/tools.ts, with its rules and words): a person types
// an address, a key and a name, one Test finds how the address is asked and what it serves, and they switch on the
// models they want. Owners and admins change them; everyone reads them. Nothing is saved unless the test passed.
//
// What differs from the hub: the test is made by the service (via `probeConnection`), as fleetd's computers'
// calls are, so only a public address or one on the team's own tailnet passes, and it uses the key as the app sealed it
// to fleetd's computers or as they keep it. Where the team's own machines keep the keys alone (`machineProbe`), one of
// them makes the test, as on the hub. No transaction is open while a test runs or a machine is asked; each write
// reads the endpoint again, locked.
import type { AiConnection, AiConnectionsGetOutput, AiConnectionTypedModel, ClaudeSeal, Person } from "fleetd/contracts";
import { checkSeals } from "fleetd/hub/claude_accounts/setup";
import {
  connectionView, contextProblem, effortsAsked, keyStays, lostWords, mergeModels, modelNameOf, modelView, nameProblem, newConnectionId, noConnection, noModel, otherKind,
  type Passed, problemOf, removedNext, runKind, switchedNext, switchProblem, typedProblem, untried, withTyped,
} from "fleetd/hub/connections/rules";
import { offline } from "fleetd/hub/link/node_errors";
import { isoMs } from "fleetd/hub/store/time";
import { usedBy } from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import { connectionAddress } from "fleetd/shared/connection_probe";
import { connectionCompany, connectionModel, connectionModelName, type ConnectionProbe } from "fleetd/shared/connections";
import { ToolError } from "fleetd/shared/errors";
import { CAP_CONNECTIONS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { allows, type Area, type Caller, outside, requireRole, together, type Tx } from "../area.ts";
import { labelled, REMOVED } from "../seeing.ts";
import { saveConnectionKey, testConnection, trialKey } from "../plugs/machines.ts";
import { machineProbe } from "../plugs/own.ts";
import { leadProfileChanged, markSwitches } from "../leads/fresh.ts";
import { signedInAgain, wakeSignedOut } from "../leads/signed_in.ts";
import { machineIds, machineLink } from "../link/area.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { refOf } from "../people/store.ts";
import { administrator } from "../people/tools.ts";
import { signinsChanged } from "../tasks/signed_out.ts";
import { reconnected } from "../tasks/usage/usage.ts";
import { forgetSecret, type NodeSecret } from "../vault/claude_accounts.ts";
import { type Out, relay, within } from "../vault/claude_tools.ts";
import { spreadSecrets } from "../vault/secret_spread.ts";
import { namedTo, pickUses } from "./ai_models.ts";
import { connectionChanged } from "./connection_follow.ts";
import { cards, type Connection, connection, connectionModelRow, connectionModels, connections, forgotten, putConnection, putModel, putModels, putProblem, removeConnection, removeModel } from "./connections.ts";
import { cachedServed } from "./models.ts";
import { aiPage, losePicks } from "./picks.ts";

async function admin(tx: Tx, caller: Caller): Promise<Person> {
  const by = await administrator(tx, caller);
  if (!by) throw new ToolError("forbidden", "Only the workspace's owners and admins change its model endpoints.", `Ask an owner or admin; they change them on ${aiPage()}.`);
  return by;
}

const secretOf = (id: string): NodeSecret => ({
  call: (set) => ({ op: "connection_key", connectionId: id, ...(set === undefined ? {} : { set: set as { endpoint: string } }) }),
  ready: async (tx, m) => {
    const link = await machineLink(tx, m);
    if (!link?.linked) throw offline(m);
    if (!link.capabilities.includes(CAP_CONNECTIONS)) throw new ToolError("invalid", `fleetd on ${m} is too old to keep an endpoint's key.`, `Update fleetd on ${m} and restart its node.`);
  },
});

/** The machines that run agents: the ones that need an endpoint's key. */
async function agentMachines(tx: Tx): Promise<string[]> {
  const [all, own] = await together(machineIds(tx), ownRunners(tx));
  return all.filter((m) => m === RUNNER_ID || own.includes(m));
}

/** The team's own that may hold a key: also one it was just sent to, which no row says yet. */
const mayHold = async (tx: Tx) => (await agentMachines(tx)).filter((m) => m !== RUNNER_ID);

/** Whose picks name each added model, by its name; a bot's only to a caller who may read its machine and sees it. */
const users = async (tx: Tx, caller: Caller) =>
  usedBy(await namedTo(tx, caller, (await pickUses(tx)).filter((u) => connectionModel(u.model) !== undefined)));

async function all(tx: Tx, caller: Caller): Promise<AiConnectionsGetOutput> {
  const by = await users(tx, caller);
  const [can, found, card, machines] = await together(administrator(tx, caller), connections(tx), cards(tx), agentMachines(tx));
  return {
    canEdit: can !== undefined,
    connections: found.map((c) => {
      const held = new Set(c.sealedOn.map((x) => x.machineId));
      const { kept = [], listed = 0 } = card.get(c.id) ?? {};
      return connectionView(c, kept, { listed, usedBy: by, missingOn: c.hasKey ? machines.filter((m) => !held.has(m) && allows(caller, "read", m)) : [] });
    }),
  };
}

async function shown(tx: Tx, caller: Caller, id: string): Promise<AiConnection> {
  const found = (await all(tx, caller)).connections.find((c) => c.id === id);
  if (found === undefined) throw noConnection();
  return found;
}

async function mustGet(tx: Tx, id: string, lock = false): Promise<Connection> {
  const c = await connection(tx, id, lock);
  if (c === undefined) throw noConnection();
  return c;
}

/** The IDs of the endpoint's models a pick names. */
const pinned = async (tx: Tx, id: string): Promise<Set<string>> =>
  new Set((await pickUses(tx)).flatMap((u) => {
    const on = connectionModel(u.model);
    return on?.connectionId === id ? [on.model] : [];
  }));

async function nameFree(tx: Tx, name: string, but?: string): Promise<void> {
  const problem = nameProblem(name, (await connections(tx)).filter((c) => c.id !== but));
  if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Type another name.");
}

const typedOf = (model: AiConnectionTypedModel | undefined): AiConnectionTypedModel | undefined => model && { id: model.id.trim(), context: model.context };

/** Every device reads the endpoints and the pickers again, and a lead whose Auto now lands elsewhere switches. */
async function changed(tx: Tx, clock: Clock, id: string, summary: string): Promise<void> {
  await leadProfileChanged(tx);
  await connectionChanged(tx, clock, id, summary);
}

/** The last change of its endpoints each team waits for, in this process. */
const turns = new Map<string, Promise<unknown>>();
/**
 * Where the team's own machines keep the keys alone, they take a changed one before its row is saved, and no transaction
 * stays open meanwhile: so the changes of a team's endpoints that could refuse that save go one after another. Such a
 * team's service is a single process (src/plugs/own.ts). Elsewhere `work` runs at once: the row's lock is enough.
 */
async function inTurn<T>(out: Out, work: () => Promise<T>): Promise<T> {
  if (machineProbe() === undefined) return await work();
  const turn = (turns.get(out.team) ?? Promise.resolve()).then(work);
  const settled = turn.catch(() => undefined);
  turns.set(out.team, settled);
  try {
    return await turn;
  } finally {
    if (turns.get(out.team) === settled) turns.delete(out.team);
  }
}

/** What a test uses for a key: one just sealed, the one saved for the endpoint, or none. */
type Key = { seals: ClaudeSeal[]; saved?: Connection };

async function keyOf(out: Out, { seals, saved }: Key): Promise<string | undefined> {
  if (seals.length > 0) {
    const seal = seals.find((x) => x.machineId === RUNNER_ID);
    if (seal === undefined) throw new ToolError("invalid", "The key wasn't sealed to fleetd's computers, which test it.", "Seal it to each machine machines_list shows, then try again.");
    return await trialKey(out.service, out.team, seal).catch((e: Error) => {
      throw new ToolError("invalid", `${e.message}.`, "Seal the key again, then try again.");
    });
  }
  if (saved === undefined) return undefined;
  const kept = await trialKey(out.service, out.team, { id: saved.id });
  if (kept !== undefined) return kept;
  // Saved on the team's own machines alone (a workspace moved here, say): one of them brings it.
  await spreadSecrets(out);
  const brought = await trialKey(out.service, out.team, { id: saved.id });
  if (brought === undefined) throw new ToolError("machine_offline", "No machine holding this endpoint's key is online to test it.", "Start fleetd on a machine, then test again.");
  return brought;
}

async function probe(out: Out, address: string, key: Key, model: string | undefined): Promise<ConnectionProbe> {
  const onMachine = machineProbe();
  if (onMachine) {
    const saved = key.saved && { id: key.saved.id, on: key.saved.sealedOn.map((s) => s.machineId) };
    return await onMachine(out, { address, seals: key.seals, ...(saved ? { saved } : {}), ...(model === undefined ? {} : { model }) });
  }
  const value = await keyOf(out, key);
  return await testConnection(out, { address, ...(value === undefined ? {} : { key: value }), ...(model === undefined ? {} : { model }) });
}

/** `probe` for an endpoint that is saved: without a model list, on a model it has already. */
async function probeSaved(out: Out, c: Connection, address: string, key: Key, model: string | undefined): Promise<ConnectionProbe> {
  const first = await probe(out, address, key, model);
  if (!("needsModel" in first)) return first;
  const own = (await within(out, (tx) => connectionModels(tx, c.id))).find((m) => m.enabled || m.typed);
  return own === undefined ? first : await probe(out, address, key, own.id);
}

/** Keeps what a passed test of `c` found: how it is asked, its models, and nothing wrong with it. */
async function keep(out: Out, tx: Tx, c: Connection, found: Passed, typed: AiConnectionTypedModel | undefined, by: Person, added = false): Promise<void> {
  const at = isoMs(out.clock.now());
  const merged = mergeModels(await connectionModels(tx, c.id), found.models, await pinned(tx, c.id));
  if (!(await putConnection(tx, { ...c, kinds: found.kinds, keyHeader: found.keyHeader, testedAt: at, updatedAt: at }, refOf(by), added))) throw noConnection();
  await putProblem(tx, c.id, undefined);
  await putModels(tx, c.id, typed === undefined ? merged : withTyped(merged, typed), at);
  // A task waiting on the endpoint goes on (src/tasks/signed_out.ts), and what a limit of it paused.
  await signinsChanged(tx);
  await reconnected({ ...out, tx }, `${connectionCompany(c.id)}:local`);
}

/** Everything that waits on an endpoint looks again, once a change of it committed. */
function looksAgain(out: Out): void {
  void spreadSecrets(out).finally(() => signedInAgain(out));
}

/** Refuses what a test of `was` found once `now` has another address or key: it says nothing of that one. */
function stillTested(was: Connection, now: Connection): void {
  if (now.address !== was.address || now.hasKey !== was.hasKey || now.sealedOn[0]?.fingerprint !== was.sealedOn[0]?.fingerprint)
    throw new ToolError("invalid", `${was.name} was changed while the test ran.`, "Test it again.");
}

/** A test of `c` as it is saved found that its key is refused: its row says so, as when a run finds it. */
async function noteRefused(out: Out, tx: Tx, c: Connection, found: ConnectionProbe): Promise<void> {
  if (!c.hasKey || !("failure" in found) || found.failure.why !== "key" || c.problem?.kind === "key") return;
  const problem = problemOf(c.name, { class: "auth", message: "" }, isoMs(out.clock.now()))!;
  await putProblem(tx, c.id, problem);
  await connectionChanged(tx, out.clock, c.id, problem.text);
}

/** `gone` takes away `models` of `c`; answers whose picks they were, in words. */
async function takeAway(out: Out, tx: Tx, c: Connection, models: readonly string[], gone: () => Promise<void>): Promise<string[]> {
  const by = await users(tx, out.caller);
  const rows = await connectionModels(tx, c.id);
  const words = [...new Set(models.flatMap((id) => by.get(connectionModelName(c.id, id)) ?? []))];
  const lost = models.map((id) => ({ model: connectionModelName(c.id, id), was: lostWords(c, rows.find((m) => m.id === id), id) }));
  await losePicks(tx, out.clock, lost, gone, cachedServed(out.service, out.team));
  return words;
}

export const connectionTools: NonNullable<Area["tools"]> = labelled(REMOVED, ["ai_connection_remove", "ai_connection_model_remove"], {
  ai_connections_get: async ({ tx, caller }) => {
    requireRole(caller, "read");
    return await all(tx, caller);
  },

  ai_connection_models_get: async ({ tx, caller }, input) => {
    requireRole(caller, "read");
    const c = await mustGet(tx, input.connectionId);
    const models = await connectionModels(tx, c.id);
    const by = await users(tx, caller);
    return { models: models.map((m) => modelView(c.id, m, by.get(connectionModelName(c.id, m.id)))) };
  },

  ai_connection_add: outside<"ai_connection_add">(async (out, input) => {
    const name = input.name.trim();
    const by = await within(out, async (tx) => {
      const by = await admin(tx, out.caller);
      await nameFree(tx, name);
      return by;
    });
    const address = connectionAddress(input.address);
    const model = typedOf(input.model);
    const wrong = typedProblem({ address, ...(model === undefined ? {} : { model }) });
    if (wrong !== undefined) return { failure: wrong };
    const typed = checkSeals(input.sealed ?? []);
    const found = await probe(out, address, { seals: typed }, model?.id);
    const stopped = untried(found);
    if (stopped !== undefined) return stopped;
    // A placeholder for no key ("none") is kept nowhere.
    const seals = (found as Passed).keyless ? [] : typed;
    await within(out, (tx) => nameFree(tx, name));
    const id = newConnectionId();
    const [sealedOn, problems] = seals.length === 0 ? [[], []] : await relay(out, secretOf(id), seals, address, [], `the key of ${name}`);
    if (seals.length > 0 && sealedOn.length === 0) throw new ToolError("failed", `No machine took the key. ${problems.join(" ")}`, "Start a machine, then add the endpoint again.");
    const connection = await inTurn(out, () => within(out, async (tx) => {
      // Still an owner or admin, now that it was tested: so each save below asks.
      await admin(tx, out.caller);
      await nameFree(tx, name);
      await keep(out, tx, { id, name, address, kinds: [], keyHeader: "bearer", hasKey: seals.length > 0, sealedOn, testedAt: "", updatedAt: "" }, found as Passed, model, by, true);
      await changed(tx, out.clock, id, `Added the endpoint ${name}`);
      return await shown(tx, out.caller, id);
    })).catch(async (e) => {
      // Not saved after all (a second one of that name): no machine keeps a key nothing names.
      await forgetSecret(out, secretOf(id), sealedOn.map((x) => x.machineId), `the key of ${name}`);
      throw e;
    });
    looksAgain(out);
    return { connection, next: [`${name} works. ${model === undefined ? "No model of it is on yet: switch on the ones to use." : `${model.id} is on.`}`, ...problems].join(" ") };
  }),

  ai_connection_set: outside<"ai_connection_set">(async (out, input) => {
    const { by, c, as } = await within(out, async (tx) => ({ by: await admin(tx, out.caller), c: await mustGet(tx, input.connectionId), as: await shown(tx, out.caller, input.connectionId) }));
    const name = input.name === undefined ? c.name : input.name.trim();
    await within(out, (tx) => nameFree(tx, name, c.id));
    const address = input.address === undefined ? c.address : connectionAddress(input.address);
    const model = typedOf(input.model);
    const wrong = typedProblem({ address, ...(model === undefined ? {} : { model }) });
    if (wrong !== undefined) return { connection: as, failure: wrong };
    const seals = checkSeals(input.sealed ?? []);
    const noKey = input.noKey === true;
    if (noKey && seals.length > 0) throw new ToolError("invalid", "An endpoint has a key or none, not both.", "Send sealed or noKey.");

    // What is saved, as it is: an address sent with it asks for the test all the same.
    const asSaved = model === undefined && address === c.address && seals.length === 0 && !(noKey && c.hasKey);
    if (asSaved && input.address === undefined) {
      return await inTurn(out, () => within(out, async (tx) => {
        await admin(tx, out.caller);
        const now = await mustGet(tx, c.id, true);
        await nameFree(tx, name, c.id);
        await putConnection(tx, { ...now, name, updatedAt: isoMs(out.clock.now()) }, refOf(by));
        await changed(tx, out.clock, c.id, name === now.name ? `Changed the endpoint ${name}` : `Renamed the endpoint ${now.name} to ${name}`);
        return { connection: await shown(tx, out.caller, c.id), next: "Saved." };
      }));
    }
    const keeps = seals.length === 0 && !noKey && c.hasKey;
    const stays = keeps ? keyStays(c.address, address) : undefined;
    if (stays !== undefined) return { connection: as, failure: stays, next: "Nothing was saved." };
    const found = await probeSaved(out, c, address, { seals, ...(keeps ? { saved: c } : {}) }, model?.id);
    const stopped = untried(found, as);
    if (stopped !== undefined && asSaved) {
      return await within(out, async (tx) => {
        await admin(tx, out.caller);
        const now = await mustGet(tx, c.id, true);
        stillTested(c, now);
        await noteRefused(out, tx, now, found);
        return { ...stopped, connection: await shown(tx, out.caller, c.id) };
      });
    }
    if (stopped !== undefined) return stopped;
    // A placeholder for no key ("none") is kept nowhere, and takes the place of the key before.
    const keyless = (found as Passed).keyless;
    // Kept by the machines alone, they take it before the row says so, as at an add: a key just typed, or theirs for the new address.
    const moves = machineProbe() !== undefined && !keyless && (seals.length > 0 || (keeps && address !== c.address));
    /** The row as this save may still change it. */
    const mine = async (tx: Tx): Promise<Connection> => {
      await admin(tx, out.caller);
      const now = await mustGet(tx, c.id, true);
      // Changed or removed while the test ran: that one holds.
      if (now.updatedAt !== c.updatedAt) throw new ToolError("invalid", `${c.name} was changed while the test ran.`, "Look at it again, then save.");
      await nameFree(tx, name, c.id);
      return now;
    };
    const { taken, set, before } = await inTurn(out, async () => {
      // A save that would be refused touches no machine's key; past here nothing refuses it.
      const still = moves ? await within(out, mine) : undefined;
      const taken = still && (await relay(out, secretOf(c.id), seals, address, still.sealedOn, `the key of ${name}`));
      if (taken?.[0].length === 0) throw new ToolError("failed", `No machine took the key. ${taken[1].join(" ")}`, "Start a machine, then save it again.");
      const set = keyless ? undefined : taken ? { endpoint: address } : seals.length > 0 ? { sealed: seals.find((x) => x.machineId === RUNNER_ID)!.sealed, endpoint: address } : keeps ? { endpoint: address } : undefined;
      const before = await within(out, async (tx) => {
        const now = taken ? await mustGet(tx, c.id, true) : await mine(tx);
        // The service's own copy of the key goes with the row, so a save that loses leaves the key in use; the machines' below.
        // The key it has, for the address it has, stays on its machines as it is, those offline too.
        const same = keeps && set !== undefined && address === c.address;
        const fingerprint = same || taken ? undefined : await saveConnectionKey(out.service, out.team, tx, c.id, set);
        const sealedOn = same ? now.sealedOn : taken ? taken[0] : fingerprint === undefined ? [] : [{ machineId: RUNNER_ID, fingerprint }];
        await keep(out, tx, { ...now, name, address, hasKey: set !== undefined, sealedOn }, found as Passed, model, by);
        await changed(tx, out.clock, c.id, `Changed the endpoint ${name}`);
        // A lead on another address of it starts again before its next message.
        await markSwitches({ ...out, tx });
        return await mayHold(tx);
      });
      if (set === undefined) await forgetSecret(out, secretOf(c.id), before, `the key of ${c.name}`);
      return { taken, set, before };
    });
    if (set !== undefined || (await within(out, (tx) => forgotten(tx, c.id, before)))) await spreadSecrets(out);
    void signedInAgain(out);
    return { connection: await within(out, (tx) => shown(tx, out.caller, c.id)), next: [`${name} works.`, ...(taken?.[1] ?? [])].join(" ") };
  }),

  ai_connection_test: outside<"ai_connection_test">(async (out, input) => {
    const { by, c } = await within(out, async (tx) => ({ by: await admin(tx, out.caller), c: await mustGet(tx, input.connectionId) }));
    const found = await probeSaved(out, c, c.address, { seals: [], ...(c.hasKey ? { saved: c } : {}) }, undefined);
    return await within(out, async (tx) => {
      await admin(tx, out.caller);
      const still = await mustGet(tx, c.id, true);
      stillTested(c, still);
      await noteRefused(out, tx, still, found);
      const stopped = untried(found, await shown(tx, out.caller, c.id));
      if (stopped !== undefined) return stopped;
      await keep(out, tx, still, found as Passed, undefined, by);
      await changed(tx, out.clock, c.id, `${still.name} works`);
      return { connection: await shown(tx, out.caller, c.id), next: `${still.name} works.` };
    }).finally(() => looksAgain(out));
  }),

  ai_connection_remove: outside<"ai_connection_remove">(async (out, input) => {
    const { machines, c, answer } = await inTurn(out, () => within(out, async (tx) => {
      await admin(tx, out.caller);
      const c = await mustGet(tx, input.connectionId, true);
      const words = await takeAway(out, tx, c, [...(await pinned(tx, c.id))], () => removeConnection(tx, c.id));
      // The service's own copy goes in the same transaction, so no call uses it again; the machines' below.
      await saveConnectionKey(out.service, out.team, tx, c.id, undefined);
      await changed(tx, out.clock, c.id, `Removed the endpoint ${c.name}`);
      return { machines: await mayHold(tx), c, answer: { ...(await all(tx, out.caller)), next: removedNext(c.name, words) } };
    }));
    if (c.hasKey) await forgetSecret(out, secretOf(c.id), machines, `the key of ${c.name}`);
    void signedInAgain(out);
    return answer;
  }),

  ai_connection_model_add: outside<"ai_connection_model_add">(async (out, input) => {
    const model = { id: input.id.trim(), context: input.context };
    const { by, c, as, row } = await within(out, async (tx) => ({
      by: await admin(tx, out.caller), c: await mustGet(tx, input.connectionId), as: await shown(tx, out.caller, input.connectionId), row: await connectionModelRow(tx, input.connectionId, model.id),
    }));
    const wrong = typedProblem({ model });
    if (wrong !== undefined) return { connection: as, failure: wrong };
    if (row?.facts.tools === false) return { connection: as, failure: { at: "model", text: switchProblem(row, c.name)! } };
    const found = await probe(out, c.address, { seals: [], ...(c.hasKey ? { saved: c } : {}) }, model.id);
    return await within(out, async (tx) => {
      await admin(tx, out.caller);
      const still = await mustGet(tx, c.id, true);
      stillTested(c, still);
      const now = await shown(tx, out.caller, c.id);
      const stopped = untried(found, now);
      if (stopped !== undefined) return stopped;
      const passed = found as Passed;
      if (!passed.kinds.includes(runKind(still.kinds))) return { connection: now, failure: otherKind(c.name, model.id) };
      // The endpoint is asked as before: what one model answers to says nothing of the others.
      await keep(out, tx, still, { ...passed, kinds: still.kinds, keyHeader: still.keyHeader }, model, by);
      await changed(tx, out.clock, c.id, `Added the model ${model.id} of ${still.name}`);
      await wakeSignedOut(tx, out.clock);
      return { connection: await shown(tx, out.caller, c.id), next: `${model.id} worked and is on.` };
    });
  }),

  ai_connection_model_set: async ({ tx, caller, clock }, input) => {
    await admin(tx, caller);
    const c = await mustGet(tx, input.connectionId, true);
    const row = await connectionModelRow(tx, c.id, input.id);
    if (row === undefined) throw noModel(c.name, input.id);
    const next = { ...row };
    if (input.context !== undefined) {
      const problem = contextProblem(input.context);
      if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Type the model's context size in tokens.");
      next.context = input.context;
    }
    if (input.efforts === null) delete next.efforts;
    else if (input.efforts !== undefined) next.efforts = effortsAsked(input.efforts);
    if (input.enabled === true && !row.enabled) {
      const problem = switchProblem(next, c.name);
      if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Switch on another model, or set what is missing.");
    }
    if (input.enabled !== undefined) next.enabled = input.enabled;
    await putModel(tx, c.id, next, isoMs(clock.now()));
    const name = modelNameOf(next);
    await changed(tx, clock, c.id, `Changed ${name} on ${c.name}`);
    // What waited for a model goes on with this one.
    if (next.enabled && !row.enabled) {
      await signinsChanged(tx);
      await wakeSignedOut(tx, clock);
    }
    return { connection: await shown(tx, caller, c.id), next: switchedNext(name, input.enabled) };
  },

  ai_connection_model_remove: async (call, input) => {
    const { tx, caller, clock } = call;
    await admin(tx, caller);
    const c = await mustGet(tx, input.connectionId, true);
    const row = await connectionModelRow(tx, c.id, input.id);
    if (row === undefined) throw noModel(c.name, input.id);
    if (!row.typed && !row.gone) throw new ToolError("invalid", `${c.name} lists ${modelNameOf(row)} itself.`, "Switch it off instead.");
    const words = await takeAway(call, tx, c, [input.id], () => removeModel(tx, c.id, input.id));
    await changed(tx, clock, c.id, `Removed the model ${row.id} of ${c.name}`);
    return { connection: await shown(tx, caller, c.id), next: removedNext(modelNameOf(row), words) };
  },
});
