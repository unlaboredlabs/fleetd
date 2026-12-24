// Settings › AI & models' added endpoints: a person types an address, a key and a name, one Test finds how the address
// is asked and what it serves, and they switch on the models they want. Owners and admins change them; everyone reads
// them. The app seals the key to each machine, as it does the providers' (../claude_accounts); a machine makes the test,
// so the hub never sees the key, and nothing is saved unless the test passed. What an endpoint may be, how lists merge
// and what is shown: ./rules.ts.
import type { AiConnection, AiConnectionsGetOutput, AiConnectionTypedModel, ClaudeSeal, Person } from "../../shared/contracts.ts";
import { connectionAddress } from "../../shared/connection_probe.ts";
import { connectionCompany, connectionModel, connectionModelName, type ConnectionProbe } from "../../shared/connections.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_CONNECTIONS } from "../../shared/node_link.ts";
import { usedBy } from "../../shared/ai_models.ts";
import { readable, requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { administrator, refOf } from "../claude_accounts/people.ts";
import { checkSeals } from "../claude_accounts/setup.ts";
import { spread } from "../claude_accounts/spread.ts";
import { forgetSecret, type NodeSecret, relaySecret } from "../claude_accounts/tools.ts";
import { leads } from "../leads/index.ts";
import { signedInAgain } from "../leads/signed_in.ts";
import { linked, nodeCan, offline, sessionCall } from "../link/node_port.ts";
import { addedOn, pickUses } from "../projects/models.ts";
import { AI_PAGE, picks } from "../projects/picks.ts";
import { store } from "../store/hub_store.ts";
import { isoMs } from "../store/time.ts";
import type { Usage } from "../usage/service.ts";
import { changed, connections } from "./index.ts";
import {
  connectionView,
  contextProblem,
  effortsAsked,
  keyStays,
  lostWords,
  mergeModels,
  modelNameOf,
  modelView,
  nameProblem,
  newConnectionId,
  noConnection,
  noModel,
  otherKind,
  type Passed,
  problemOf,
  removedNext,
  runKind,
  switchedNext,
  switchProblem,
  typedProblem,
  untried,
  withTyped,
} from "./rules.ts";
import type { Connection } from "./store.ts";

const now = (hub: Hub) => isoMs(hub.clock.now());

function admin(hub: Hub, caller: Caller): Person {
  const by = administrator(hub, caller);
  if (by === undefined) throw new ToolError("forbidden", "Only the workspace's owners and admins change its model endpoints.", `Ask an owner or admin; they change them on ${AI_PAGE}.`);
  return by;
}

/** The machines that run agents: the ones that need an endpoint's key. */
const agentMachines = (hub: Hub): string[] =>
  store(hub)
    .machinesList()
    .filter((m) => m.agentsMac !== true)
    .map((m) => m.machineId);

const secretOf = (id: string): NodeSecret => ({
  call: (set) => ({ op: "connection_key", connectionId: id, ...(set === undefined ? {} : { set }) }),
  ready: (hub, m) => {
    if (!linked(hub, m)) throw offline(m);
    if (!nodeCan(hub, m, CAP_CONNECTIONS)) throw new ToolError("invalid", `fleetd on ${m} is too old to keep an endpoint's key.`, `Update fleetd on ${m} and restart its node.`);
  },
});

/** Whose picks name each added model, by its name; a bot's only to a caller who may read its machine. */
const users = (hub: Hub, caller: Caller) =>
  usedBy(pickUses(hub.db.conn).filter((u) => connectionModel(u.model) !== undefined && (u.bot === undefined || readable(caller, u.machine))));

function shown(hub: Hub, caller: Caller, c: Connection, by = users(hub, caller)): AiConnection {
  const s = connections(hub);
  const held = new Set(c.sealedOn.map((x) => x.machineId));
  return connectionView(c, s.kept(c.id), { listed: s.listed(c.id), usedBy: by, missingOn: c.hasKey ? agentMachines(hub).filter((m) => !held.has(m) && readable(caller, m)) : [] });
}

function all(hub: Hub, caller: Caller): AiConnectionsGetOutput {
  const by = users(hub, caller);
  return { canEdit: administrator(hub, caller) !== undefined, connections: connections(hub).all().map((c) => shown(hub, caller, c, by)) };
}

/** The IDs of `c`'s models a pick names. */
const pinned = (hub: Hub, id: string): Set<string> =>
  new Set(
    pickUses(hub.db.conn).flatMap((u) => {
      const on = connectionModel(u.model);
      return on?.connectionId === id ? [on.model] : [];
    }),
  );

/** The test, on a machine that has the key: one `seals` are for, else one holding `saved`'s, else any for no key. */
async function probe(hub: Hub, address: string, key: { seals: ClaudeSeal[]; saved?: Connection }, model: string | undefined): Promise<ConnectionProbe> {
  const { seals, saved } = key;
  const from = seals.length > 0 ? seals.map((x) => x.machineId) : saved !== undefined ? saved.sealedOn.map((x) => x.machineId) : agentMachines(hub);
  const online = from.filter((m) => linked(hub, m));
  const machine = online.find((m) => nodeCan(hub, m, CAP_CONNECTIONS));
  if (machine === undefined) {
    throw online.length > 0
      ? new ToolError("invalid", `fleetd on ${online[0]} is too old to test an endpoint.`, `Update fleetd on ${online[0]} and restart its node.`)
      : new ToolError("machine_offline", saved !== undefined && seals.length === 0 ? "No machine holding this endpoint's key is online to test it." : "No machine is online to test the endpoint.", "Start fleetd on a machine, then test again.");
  }
  const seal = seals.find((x) => x.machineId === machine);
  const out = await sessionCall(hub, machine, {
    op: "connection_probe",
    address,
    ...(seal !== undefined ? { trial: { sealed: seal.sealed } } : saved !== undefined ? { connectionId: saved.id } : {}),
    ...(model === undefined ? {} : { model }),
  });
  if (out.kind !== "connection_probed") throw new ToolError("failed", `${machine} couldn't run the test.`, "Try again.");
  return out as unknown as ConnectionProbe;
}

/** `probe` for an endpoint that is saved: without a model list, on a model it has already. */
async function probeSaved(hub: Hub, c: Connection, address: string, key: Parameters<typeof probe>[2], model: string | undefined): Promise<ConnectionProbe> {
  const first = await probe(hub, address, key, model);
  if (!("needsModel" in first)) return first;
  const own = connections(hub).models(c.id).find((m) => m.enabled || m.typed);
  return own === undefined ? first : await probe(hub, address, key, own.id);
}

/** The key `c` is saved with, refused by a test at its own address: its row says so. Not for a test of one
 * typed model, which a good key may simply not be allowed. */
function noteRefused(hub: Hub, c: Connection, found: ConnectionProbe): void {
  const s = connections(hub);
  if (!c.hasKey || !("failure" in found) || found.failure.why !== "key") return;
  const still = s.get(c.id);
  if (still === undefined || still.updatedAt !== c.updatedAt || still.problem?.kind === "key") return;
  const refused = problemOf(still.name, { class: "auth", message: "" }, now(hub))!;
  s.putProblem(c.id, refused);
  changed(hub, still, refused.text);
}

/** Keeps what a passed test of `c` found: how it is asked, its models, and nothing wrong with it. */
function keep(hub: Hub, c: Connection, found: Passed, typed: AiConnectionTypedModel | undefined, by: Person): Connection {
  const s = connections(hub);
  const at = now(hub);
  const next: Connection = { ...c, kinds: found.kinds, keyHeader: found.keyHeader, testedAt: at, updatedAt: at };
  delete next.problem;
  hub.db.transaction(() => {
    const merged = mergeModels(s.models(c.id), found.models, pinned(hub, c.id));
    s.put(next, refOf(by));
    s.putProblem(c.id, undefined);
    s.putModels(c.id, typed === undefined ? merged : withTyped(merged, typed), at);
  });
  return next;
}

/** Everything that waits on `c` looks again: what a limit of it held goes on. */
function looksAgain(hub: Hub, c: Connection): void {
  void hub
    .peek<Usage>("usage")
    ?.reconnected(`${connectionCompany(c.id)}:local`)
    .catch((error) => console.warn("usage: an endpoint's paused work wasn't resumed:", error));
  signedInAgain(hub);
  void spread(hub);
}

const typedOf = (model: AiConnectionTypedModel | undefined): AiConnectionTypedModel | undefined => model && { id: model.id.trim(), context: model.context };

/**
 * `gone` takes away `models` of `c`: every pick on one goes to Auto, never to another endpoint's model of that ID, and
 * the leads that ran on one move to what Auto runs. Answers whose picks they were, in words.
 */
function takeAway(hub: Hub, caller: Caller, c: Connection, models: readonly string[], gone: () => void): string[] {
  const by = users(hub, caller);
  const words = [...new Set(models.flatMap((id) => by.get(connectionModelName(c.id, id)) ?? []))];
  hub.db.transaction(() => {
    const lost = models.flatMap((id) => picks(hub).lose(connectionModelName(c.id, id), lostWords(c, connections(hub).model(c.id, id), id)));
    gone();
    for (const { r, part } of lost) if (part === "leads") leads(hub).selectionChanged(r);
  });
  return words;
}

export function register(tools: Registry): void {
  tools.add("ai_connections_get", (hub, caller) => {
    requireRole(caller, "read");
    return all(hub, caller);
  });

  tools.add("ai_connection_models_get", (hub, caller, input) => {
    requireRole(caller, "read");
    const s = connections(hub);
    const c = s.get(input.connectionId);
    if (c === undefined) throw noConnection();
    const by = users(hub, caller);
    return { models: s.models(c.id).map((m) => modelView(c.id, m, by.get(connectionModelName(c.id, m.id)))) };
  });

  tools.add("ai_connection_add", async (hub, caller, input) => {
    const by = admin(hub, caller);
    const s = connections(hub);
    const name = input.name.trim();
    const free = () => {
      const problem = nameProblem(name, s.all());
      if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Type another name.");
    };
    free();
    const address = connectionAddress(input.address);
    const model = typedOf(input.model);
    const wrong = typedProblem({ address, ...(model === undefined ? {} : { model }) });
    if (wrong !== undefined) return { failure: wrong };
    const seals = checkSeals(input.sealed ?? []);
    const found = await probe(hub, address, { seals }, model?.id);
    const stopped = untried(found);
    if (stopped !== undefined) return stopped;
    free();
    const id = newConnectionId();
    const kept = (found as Passed).keyless ? [] : seals;
    const [sealedOn, problems] = kept.length === 0 ? [[], []] : await relaySecret(hub, secretOf(id), kept, address, []);
    if (kept.length > 0 && sealedOn.length === 0) throw new ToolError("failed", `No machine took the key. ${problems.join(" ")}`, "Start a machine, then add the endpoint again.");
    const at = now(hub);
    const c = keep(hub, { id, name, address, kinds: [], keyHeader: "bearer", hasKey: kept.length > 0, sealedOn, testedAt: at, updatedAt: at }, found as Passed, model, by);
    changed(hub, c, `Added the endpoint ${name}`);
    looksAgain(hub, c);
    return { connection: shown(hub, caller, c), next: [`${name} works. ${model === undefined ? "No model of it is on yet: switch on the ones to use." : `${model.id} is on.`}`, ...problems].join(" ") };
  });

  tools.add("ai_connection_set", async (hub, caller, input) => {
    const by = admin(hub, caller);
    const s = connections(hub);
    const c = s.get(input.connectionId);
    if (c === undefined) throw noConnection();
    const name = input.name === undefined ? c.name : input.name.trim();
    const others = () => s.all().filter((o) => o.id !== c.id);
    const problem = nameProblem(name, others());
    if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Type another name.");
    const address = input.address === undefined ? c.address : connectionAddress(input.address);
    const model = typedOf(input.model);
    const wrong = typedProblem({ address, ...(model === undefined ? {} : { model }) });
    if (wrong !== undefined) return { connection: shown(hub, caller, c), failure: wrong };
    const seals = checkSeals(input.sealed ?? []);
    const noKey = input.noKey === true;
    if (noKey && seals.length > 0) throw new ToolError("invalid", "An endpoint has a key or none, not both.", "Send sealed or noKey.");

    // A name alone needs no test. An address sent asks for one, the saved one too: its key or its models may have changed.
    if (input.address === undefined && seals.length === 0 && !(noKey && c.hasKey) && model === undefined) {
      const next: Connection = { ...c, name, updatedAt: now(hub) };
      s.put(next, refOf(by));
      changed(hub, next, name === c.name ? `Changed the endpoint ${name}` : `Renamed the endpoint ${c.name} to ${name}`);
      return { connection: shown(hub, caller, next), next: "Saved." };
    }
    const keeps = seals.length === 0 && !noKey && c.hasKey;
    const stays = keeps ? keyStays(c.address, address) : undefined;
    if (stays !== undefined) return { connection: shown(hub, caller, c), failure: stays, next: "Nothing was saved." };
    const found = await probeSaved(hub, c, address, { seals, ...(keeps ? { saved: c } : {}) }, model?.id);
    const moves = address !== c.address;
    if (keeps && !moves && model === undefined) noteRefused(hub, c, found);
    const stopped = untried(found, shown(hub, caller, s.get(c.id) ?? c));
    if (stopped !== undefined) return stopped;
    // Changed or removed while the test ran: that one holds.
    const still = s.get(c.id);
    if (still === undefined) throw noConnection();
    if (still.updatedAt !== c.updatedAt) throw new ToolError("invalid", `${c.name} was changed while the test ran.`, "Look at it again, then save.");
    const taken = nameProblem(name, others());
    if (taken !== undefined) throw new ToolError("invalid", `${taken}.`, "Type another name.");
    const secret = secretOf(c.id);
    let sealedOn = still.sealedOn;
    let problems: string[] = [];
    const kept = (found as Passed).keyless ? [] : seals;
    // A saved key that stays where it was stays on its machines, one that is offline too.
    if (kept.length > 0 || (keeps && moves)) {
      [sealedOn, problems] = await relaySecret(hub, secret, kept, address, still.sealedOn);
      if (sealedOn.length === 0) throw new ToolError("failed", `No machine took it. ${problems.join(" ")}`, "Save it again with a machine online.");
    } else if (!keeps) {
      await forgetSecret(hub, secret, still.sealedOn.map((x) => x.machineId), `the key of ${c.name}`);
      sealedOn = [];
    }
    const next = keep(hub, { ...still, name, address, hasKey: keeps || kept.length > 0, sealedOn }, found as Passed, model, by);
    changed(hub, next, `Changed the endpoint ${name}`);
    looksAgain(hub, next);
    return { connection: shown(hub, caller, next), next: [`${name} works.`, ...problems].join(" ") };
  });

  tools.add("ai_connection_test", async (hub, caller, input) => {
    const by = admin(hub, caller);
    const s = connections(hub);
    const c = s.get(input.connectionId);
    if (c === undefined) throw noConnection();
    const found = await probeSaved(hub, c, c.address, { seals: [], ...(c.hasKey ? { saved: c } : {}) }, undefined);
    noteRefused(hub, c, found);
    const still = s.get(c.id);
    if (still === undefined) throw noConnection();
    const stopped = untried(found, shown(hub, caller, still));
    if (stopped !== undefined) return stopped;
    if (still.address !== c.address) throw new ToolError("invalid", `${c.name} was changed while the test ran.`, "Test it again.");
    const next = keep(hub, still, found as Passed, undefined, by);
    changed(hub, next, `${next.name} works`);
    looksAgain(hub, next);
    return { connection: shown(hub, caller, next), next: `${next.name} works.` };
  });

  tools.add("ai_connection_remove", async (hub, caller, input) => {
    admin(hub, caller);
    const s = connections(hub);
    const c = s.get(input.connectionId);
    if (c === undefined) throw noConnection();
    const words = takeAway(hub, caller, c, [...pinned(hub, c.id)], () => s.remove(c.id));
    changed(hub, c, `Removed the endpoint ${c.name}`);
    if (c.hasKey) await forgetSecret(hub, secretOf(c.id), c.sealedOn.map((x) => x.machineId), `the key of ${c.name}`);
    signedInAgain(hub);
    return { ...all(hub, caller), next: removedNext(c.name, words) };
  });

  tools.add("ai_connection_model_add", async (hub, caller, input) => {
    const by = admin(hub, caller);
    const s = connections(hub);
    const c = s.get(input.connectionId);
    if (c === undefined) throw noConnection();
    const model = { id: input.id.trim(), context: input.context };
    const wrong = typedProblem({ model });
    if (wrong !== undefined) return { connection: shown(hub, caller, c), failure: wrong };
    if (s.model(c.id, model.id)?.facts.tools === false) return { connection: shown(hub, caller, c), failure: { at: "model", text: switchProblem(s.model(c.id, model.id)!, c.name)! } };
    const found = await probe(hub, c.address, { seals: [], ...(c.hasKey ? { saved: c } : {}) }, model.id);
    const still = s.get(c.id);
    if (still === undefined) throw noConnection();
    const stopped = untried(found, shown(hub, caller, still));
    if (stopped !== undefined) return stopped;
    const passed = found as Passed;
    if (!passed.kinds.includes(runKind(still.kinds))) {
      return { connection: shown(hub, caller, still), failure: otherKind(c.name, model.id) };
    }
    // The endpoint is asked as before: what one model answers to says nothing of the others.
    const next = keep(hub, still, { ...passed, kinds: still.kinds, keyHeader: still.keyHeader }, model, by);
    changed(hub, next, `Added the model ${model.id} of ${c.name}`);
    return { connection: shown(hub, caller, next), next: `${model.id} worked and is on.` };
  });

  tools.add("ai_connection_model_set", (hub, caller, input) => {
    admin(hub, caller);
    const s = connections(hub);
    const c = s.get(input.connectionId);
    const model = c && s.model(c.id, input.id);
    if (c === undefined || model === undefined) throw c === undefined ? noConnection() : noModel(c.name, input.id);
    const next = { ...model };
    if (input.context !== undefined) {
      const problem = contextProblem(input.context);
      if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Type the model's context size in tokens.");
      next.context = input.context;
    }
    if (input.efforts === null) delete next.efforts;
    else if (input.efforts !== undefined) next.efforts = effortsAsked(input.efforts);
    if (input.enabled === true && !model.enabled) {
      const problem = switchProblem(next, c.name);
      if (problem !== undefined) throw new ToolError("invalid", `${problem}.`, "Switch on another model, or set what is missing.");
    }
    if (input.enabled !== undefined) next.enabled = input.enabled;
    s.putModel(c.id, next, now(hub));
    const name = modelNameOf(next);
    changed(hub, c, `Changed ${name} on ${c.name}`);
    return {
      connection: shown(hub, caller, c),
      next: input.enabled === true && addedOn(hub).length === 0 ? `${name} is on. It shows in the pickers once fleetd on a machine can run it.` : switchedNext(name, input.enabled),
    };
  });

  tools.add("ai_connection_model_remove", (hub, caller, input) => {
    admin(hub, caller);
    const s = connections(hub);
    const c = s.get(input.connectionId);
    const model = c && s.model(c.id, input.id);
    if (c === undefined || model === undefined) throw c === undefined ? noConnection() : noModel(c.name, input.id);
    if (!model.typed && !model.gone) throw new ToolError("invalid", `${c.name} lists ${modelNameOf(model)} itself.`, "Switch it off instead.");
    const words = takeAway(hub, caller, c, [input.id], () => s.removeModel(c.id, input.id));
    changed(hub, c, `Removed the model ${model.id} of ${c.name}`);
    return { connection: shown(hub, caller, c), next: removedNext(modelNameOf(model), words) };
  });
}
