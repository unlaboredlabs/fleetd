// Settings › AI & models › Flags and variables (the hub's hub/tool_options/tools.ts, with its rules and words): the
// command-line flags and environment variables fleetd starts each coding tool with beside its own. Owners and admins
// change them; everyone reads them, never a variable's value. One computer starts the tool with all of it before
// anything is saved.
//
// What differs from the hub: fleetd's computers' copy of a value is saved with the options, in one transaction, and the
// team's own machines are brought theirs from it (../vault/secret_spread.ts), so no value is ever half saved. Where the
// team's own machines keep the values alone (`machineProbe`), they take each before it is saved, as on the hub, and the one before stays until
// then. No transaction is open while a computer is asked.
import type { ClaudeSeal, ClaudeSealedOn, Person, ToolOptionsEntry } from "fleetd/contracts";
import { checkSeals } from "fleetd/hub/claude_accounts/setup";
import { isoMs } from "fleetd/hub/store/time";
import { NodeCommandError } from "fleetd/hub/link/commands";
import { fromExecutor, offline } from "fleetd/hub/link/node_errors";
import { entriesOf, notAdmin, savedNext, type Wanted, wanted } from "fleetd/hub/tool_options/rules";
import { ToolError } from "fleetd/shared/errors";
import { CAP_TOOL_OPTIONS } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { type CodingToolId, codingToolName } from "fleetd/shared/tool_options";
import { allows, type Area, type Caller, outside, perInstance, requireRole, together, type Tx } from "../area.ts";
import { forgetToolVariables, saveToolVariable } from "../plugs/machines.ts";
import { machineProbe } from "../plugs/own.ts";
import { machineIds, machineLink } from "../link/area.ts";
import { ownRunners } from "../machines/own_runners.ts";
import { refOf } from "../people/store.ts";
import { administrator } from "../people/tools.ts";
import { forgetSecret, type NodeSecret } from "../vault/claude_accounts.ts";
import { type Out, relay, within } from "../vault/claude_tools.ts";
import { nodeCall, sessionCall } from "../vault/node.ts";
import { spreadSecrets } from "../vault/secret_spread.ts";
import { bringOptions } from "../vault/tool_options.ts";
import { type Kept, optionsChanged, putSealedOn, putToolOptions, toolOption, toolOptions } from "./tool_options.ts";

async function admin(tx: Tx, caller: Caller): Promise<Person> {
  const by = await administrator(tx, caller);
  if (!by) throw notAdmin();
  return by;
}

/** The machines that run agents, fleetd's computers first. */
async function agentMachines(tx: Tx): Promise<string[]> {
  const [all, own] = await together(machineIds(tx), ownRunners(tx));
  return [...all.filter((m) => m === RUNNER_ID), ...own];
}

async function shown(tx: Tx, caller: Caller): Promise<ToolOptionsEntry[]> {
  const [rows, all] = await together(toolOptions(tx), agentMachines(tx));
  const machines = all.filter((m) => allows(caller, "read", m));
  const missing = (tool: CodingToolId, name: string) => {
    const on = rows.find((r) => r.tool === tool)?.sealedOn[name] ?? [];
    return machines.filter((m) => !on.some((x) => x.machineId === m));
  };
  return entriesOf(rows.map((r) => ({ ...r, starts: r.starts.filter((s) => allows(caller, "read", s.machineId)) })), missing);
}

/** One real start with `want`, on a computer that has every value: why it failed, or nothing. */
async function tryOne(out: Out, want: Wanted, saved: Kept | undefined): Promise<string | undefined> {
  const tool = codingToolName(want.tool);
  const online = await within(out, async (tx) => {
    const found: { id: string; able: boolean }[] = [];
    for (const id of await agentMachines(tx)) {
      const link = await machineLink(tx, id);
      if (link?.linked) found.push({ id, able: link.capabilities.includes(CAP_TOOL_OPTIONS) });
    }
    return found;
  });
  if (online.length === 0) throw new ToolError("machine_offline", `No machine is online to start ${tool} with them.`, "Start fleetd on a machine, then save again.");
  const able = online.filter((m) => m.able).map((m) => m.id);
  if (able.length === 0) throw new ToolError("invalid", `fleetd on ${online[0]!.id} is too old to start a coding tool with flags and variables of yours.`, `Update fleetd on ${online[0]!.id} and restart its node.`);
  const machines = able.filter((m) => want.variables.every((v) => (v.sealed ?? saved?.sealedOn[v.name] ?? []).some((x) => x.machineId === m)));
  if (machines.length === 0) throw new ToolError("machine_offline", "No machine online has the value of every variable.", "Start the machine that has them, or type the values again.");
  let why: ToolError | undefined;
  let failure: string | undefined;
  for (const m of machines) {
    const variables = want.variables.map(({ name, sealed }) => {
      const seal = sealed?.find((x) => x.machineId === m);
      return { name, ...(seal === undefined ? {} : { sealed: seal.sealed }) };
    });
    try {
      const said = await sessionCall(out, m, { op: "tool_try", tool: want.tool, flags: want.flags, variables });
      why = undefined;
      failure = typeof said.failure === "string" ? said.failure : undefined;
      if (said.notHere !== true) return failure;
    } catch (e) {
      // No computer for it now, or a machine gone meanwhile: another may tell.
      if (!(e instanceof ToolError)) throw e;
      why ??= e;
    }
  }
  if (why !== undefined && failure === undefined) throw why;
  return failure;
}

const secretOf = (tool: CodingToolId, name: string): NodeSecret => ({
  call: (set) => ({ op: "tool_variable", tool, name, ...(set === undefined ? {} : { set: set as { sealed: string } }) }),
  ready: async (tx, m) => {
    const link = await machineLink(tx, m);
    if (!link?.linked) throw offline(m);
    if (!link.capabilities.includes(CAP_TOOL_OPTIONS)) throw new ToolError("invalid", `fleetd on ${m} is too old to keep ${codingToolName(tool)}'s variables.`, `Update fleetd on ${m} and restart its node.`);
  },
});

const changedMeanwhile = (tool: CodingToolId) => new ToolError("invalid", `${codingToolName(tool)}'s flags and variables were changed while it was tried.`, "Look at them again, then save.");

/** The saves under way of each tool whose values only the team's own machines keep: one after another, so that none
 * replaces or takes back a value of another's. */
const saves = perInstance(() => new Map<CodingToolId, Promise<unknown>>());

function inTurn<T>(out: Out, tool: CodingToolId, work: () => Promise<T>): Promise<T> {
  const under = saves(out.service);
  const mine = (under.get(tool) ?? Promise.resolve()).then(work);
  under.set(tool, mine.catch(() => {}));
  return mine;
}

/** The values just typed, on the team's own machines, which alone keep them. Each is first put there under another name
 * (`as`), which shows that a machine takes it: a name with a value keeps it until the options are saved, and a new
 * name's would be forgotten, as a machine brought the saved options (another tool's save, its own link) keeps no other. */
type Taken = { name: string; as: string; had: boolean; seals: ClaudeSeal[]; on: ClaudeSealedOn[]; problems: string[] };

/** Has the machines take each value typed; none kept by any machine: nothing is saved, and none lost what it held. */
async function take(out: Out, want: Wanted, saved: Kept | undefined): Promise<Taken[]> {
  const now = await within(out, (tx) => toolOption(tx, want.tool));
  if (now?.updatedAt !== saved?.updatedAt) throw changedMeanwhile(want.tool);
  const used = new Set([...(now?.variables ?? []), ...want.variables.map((v) => v.name)]);
  const spare = () => {
    let n = 1;
    while (used.has(`NEW_VALUE_${n}`)) n++;
    used.add(`NEW_VALUE_${n}`);
    return `NEW_VALUE_${n}`;
  };
  const taken: Taken[] = [];
  for (const { name, sealed: seals } of want.variables) {
    if (seals === undefined) continue;
    const as = spare();
    const [on, wrong] = await relay(out, secretOf(want.tool, as), seals, undefined, [], `the value of ${name}`);
    const problems = wrong.map((why) => why.replaceAll(as, name));
    if (on.length === 0) {
      await untake(out, want.tool, taken);
      throw new ToolError("machine_offline", `No machine kept the value of ${name}, so nothing was saved. ${problems.join(" ")}`, "Try again.");
    }
    taken.push({ name, as, had: (now?.sealedOn[name]?.length ?? 0) > 0, seals: seals.filter((s) => on.some((x) => x.machineId === s.machineId)), on, problems });
  }
  return taken;
}

/** The machines forget what `take` had them put under names no saved options have. */
async function untake(out: Out, tool: CodingToolId, taken: Taken[]): Promise<void> {
  for (const { name, as, on } of taken) await forgetSecret(out, secretOf(tool, as), on.map((x) => x.machineId), `the value of ${name}`);
}

/** A new value in the old one's place on each machine: `on` have it. One that refused it, or wasn't asked, has the old
 * one still; of one that was asked and gave no answer nobody knows which it has (`unsure`). */
async function put(out: Out, secret: NodeSecret, seals: ClaudeSeal[]): Promise<{ on: ClaudeSealedOn[]; unsure: string[]; problems: string[] }> {
  const on: ClaudeSealedOn[] = [];
  const unsure: string[] = [];
  const problems: string[] = [];
  for (const { machineId, sealed } of seals) {
    try {
      await within(out, (tx) => secret.ready(tx, machineId));
      const { fingerprint } = await nodeCall(out.service, out.team, machineId, "project", secret.call({ sealed }), 15_000);
      if (typeof fingerprint === "string") on.push({ machineId, fingerprint });
      else problems.push(`${machineId} kept nothing.`);
    } catch (e) {
      const why = (e as Error).cause;
      if (why !== undefined && !(why instanceof NodeCommandError && why.reason === "offline")) unsure.push(machineId);
      problems.push(e instanceof ToolError ? e.message : `${machineId}: ${fromExecutor(e).message}`);
    }
  }
  return { on: on.sort((a, b) => (a.machineId < b.machineId ? -1 : 1)), unsure, problems };
}

const notPut = (name: string, had: boolean) => (had ? `${name} still has the value it had: type the new one again.` : `No machine kept the value of ${name}: type it again.`);

/**
 * The options are saved: each new value takes its name, and an old one's place. Until that is known, the workspace
 * names no machine as holding the variable, so none passes on a value nobody confirmed, whichever machine links again
 * or whenever fleetd stops: the variable then shows as missing, to be typed again. An agent that starts meanwhile has
 * the old value or the new one, as its machine reads its own file. Answers with what went wrong.
 */
async function replaceOld(out: Out, tool: CodingToolId, taken: Taken[]): Promise<string[]> {
  const problems = taken.flatMap((t) => t.problems);
  if (taken.length === 0) return problems;
  // Between two passes: one under way ends while the holders it read are still written down, else it would take the
  // variable for removed and have the machine it brings the old value to forget it.
  let before: Map<string, ClaudeSealedOn[]> | undefined;
  await spreadSecrets(out, undefined, async () => {
    before = await within(out, async (tx) => {
      const now = await toolOption(tx, tool, true);
      const held = new Map(taken.map(({ name }) => [name, now?.sealedOn[name] ?? []]));
      if (now) for (const { name } of taken) if (now.variables.includes(name)) await putSealedOn(tx, now, name, []);
      return held;
    });
  });
  // That failed, which the pass only logs: every machine keeps the old values.
  if (before === undefined) {
    await untake(out, tool, taken);
    return [...problems, ...taken.map(({ name, had }) => notPut(name, had))];
  }
  for (const { name, seals } of taken) {
    const secret = secretOf(tool, name);
    const { on, unsure, problems: wrong } = await put(out, secret, seals);
    const was = before.get(name)!;
    // None is known to have the new one: the old one stays the variable's on the machines that have it still.
    const holds = on.length > 0 ? on : was.filter((x) => !unsure.includes(x.machineId));
    // While none is listed: one that links again after this is brought the new value, and isn't told to forget that.
    if (on.length > 0) await forgetSecret(out, secret, was.map((x) => x.machineId).filter((m) => !on.some((x) => x.machineId === m)), `the value of ${name}`);
    await within(out, async (tx) => {
      const now = await toolOption(tx, tool, true);
      if (now?.variables.includes(name)) await putSealedOn(tx, now, name, holds);
    });
    if (on.length === 0) problems.push(holds.length > 0 || unsure.length === 0 ? notPut(name, holds.length > 0) : `fleetd can't tell which value ${name} has now: type the new one again.`);
    problems.push(...wrong);
  }
  await untake(out, tool, taken);
  return problems;
}

export const toolOptionTools: NonNullable<Area["tools"]> = {
  tool_options_get: async ({ tx, caller }) => {
    requireRole(caller, "read");
    const [by, tools] = await together(administrator(tx, caller), shown(tx, caller));
    return { canEdit: by !== undefined, tools };
  },

  tool_options_set: outside<"tool_options_set">(async (out, input) => {
    const { by, saved } = await within(out, async (tx) => ({ by: await admin(tx, out.caller), saved: await toolOption(tx, input.tool) }));
    const want = wanted(input, (_tool, name) => (saved?.sealedOn[name]?.length ?? 0) > 0);
    const own = machineProbe() !== undefined;
    for (const v of want.variables) {
      if (v.sealed === undefined) continue;
      checkSeals(v.sealed);
      if (!own && !v.sealed.some((s) => s.machineId === RUNNER_ID)) throw new ToolError("invalid", `The value of ${v.name} wasn't sealed to fleetd's computers, which keep it.`, "Seal it to each machine machines_list shows, then try again.");
    }
    const entry = (tx: Tx) => shown(tx, out.caller).then((all) => all.find((t) => t.tool === want.tool)!);
    if (want.flags.length + want.variables.length > 0) {
      const failure = await tryOne(out, want, saved);
      if (failure !== undefined) return { tool: await within(out, entry), failure, next: "Nothing was saved." };
    }
    const save = async (): Promise<string[]> => {
      const taken = own ? await take(out, want, saved) : undefined;
      await within(out, async (tx) => {
        // Still an owner or admin, now that it was tried.
        await admin(tx, out.caller);
        const still = await toolOption(tx, want.tool, true);
        const sealedOn: Kept["sealedOn"] = {};
        for (const v of want.variables) {
          // One typed for the team's own machines gets its value once this is saved (`replaceOld`).
          if (v.sealed === undefined || own) {
            sealedOn[v.name] = still?.sealedOn[v.name] ?? [];
            continue;
          }
          const seal = v.sealed.find((s) => s.machineId === RUNNER_ID)!.sealed;
          const fingerprint = await saveToolVariable(out.service, out.team, tx, want.tool, v.name, { sealed: seal }).catch((e: Error) => {
            throw new ToolError("invalid", `fleetd's computers couldn't keep the value of ${v.name}: ${e.message}.`, "Type it again, then save.");
          });
          sealedOn[v.name] = [{ machineId: RUNNER_ID, fingerprint: fingerprint! }];
        }
        const names = want.variables.map((v) => v.name);
        // Changed while it was tried: that one holds, and the values above go with this transaction.
        const as = { tool: want.tool, flags: want.line, variables: names, sealedOn, updatedAt: isoMs(out.clock.now()) };
        if (still?.updatedAt !== saved?.updatedAt || !(await putToolOptions(tx, as, saved?.updatedAt, refOf(by)))) {
          throw changedMeanwhile(want.tool);
        }
        await forgetToolVariables(tx, want.tool, names);
        await optionsChanged(tx, out.clock, want.tool, `Changed the flags and variables of ${codingToolName(want.tool)}`);
      }).catch(async (e: unknown) => {
        if (taken) await untake(out, want.tool, taken);
        throw e;
      });
      return taken ? await replaceOld(out, want.tool, taken) : [];
    };
    const missed = own ? await inTurn(out, want.tool, save) : await save();
    let problems: string[] = [];
    await spreadSecrets(out, undefined, async () => void (problems = await bringOptions(out)));
    problems = [...new Set([...missed, ...problems])];
    return { tool: await within(out, entry), next: savedNext(want, problems) };
  }),
};
