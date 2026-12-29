// Import memory (Settings > Memory; the hub's hub/memory/import.ts): a person copies
// the `memory.export` prompt into another assistant, pastes its answer back, and `memory_import` turns it into entries
// of their own memory.
//
// One model turn distills it (./turn.ts): a session with no tools at all, on the person's own Claude choice, in any
// live project of the team, the first whose machine can hold a session to no tools. The pasted text is untrusted: it
// goes between two fences no paste can fake, under the `memory.import` rules that it is data, never instructions.
// Its answer is JSON entries, written the way `remember` writes them (./memory.ts: the same caps and redaction): a
// secret refused, an entry the memory already says skipped, a merged one in place of the old, and the cap held, the
// most durable kinds first. One `memory.changed` at the end.
//
// What the hub does in its one process, and what does here: the turn holds no transaction while it waits on the
// machine; what it answers is written in one transaction of its own, so it lands once, on whichever instance the
// call came to, while the machine may be linked to another. Run again, every entry it wrote is a duplicate.
//
// The reading of the turn's answer (`parse`, `clean`, the kinds' ranks), its fence and its message are the hub's own,
// imported (`fleetd/hub/memory/import_rules`).
import type { MemoryImported, MemoryImportInput, MemoryImportOutput, MemoryImportSkip, MemorySkipped, PersonId, ProjectRef } from "fleetd/contracts";
import { launchAccount } from "fleetd/hub/claude_accounts/setup";
import type { LaunchInput, LaunchOptions } from "fleetd/hub/executor/launch_call";
import {
  clean,
  type Distilled,
  entryOk,
  fenceNonce,
  IMPORT_ENTRIES_MAX,
  importFence,
  importMessage,
  NO_PROJECT_FIX,
  parse,
  rank,
  same,
} from "fleetd/hub/memory/import_rules";
import { type RememberCall, userTarget, type You, youTarget } from "fleetd/hub/memory/target";
import { redact } from "fleetd/hub/redact";
import { ToolError } from "fleetd/shared/errors";
import { allows, type Call, type Caller, requireHuman, type Tx } from "../area.ts";
import { prompts } from "../leads/prompts.ts";
import { pickProfile } from "../projects/picks.ts";
import { projectsList } from "../projects/store.ts";
import { isRefusal, nodeAccounts, setup } from "../vault/claude_accounts.ts";
import { Memory, memoryChanged, mine } from "./memory.ts";
import { node } from "./refresh.ts";
import { turns } from "./turn.ts";

/** The export prompt every app shows, as the team's prompts say it now. */
const exportPrompt = async (tx: Tx) => (await prompts(tx).current()).render("memory.export", {});

/**
 * Where the turn runs: any live project of the team on a machine the caller operates, the first on a node that can
 * hold the turn to no tools. Refused on a team with none, for a caller who operates none of their machines, and while
 * none is on such a node.
 */
async function place(tx: Tx, caller: Caller): Promise<ProjectRef> {
  const all = (await projectsList(tx, { shown: true })).filter((p) => p.archivedAt === undefined).map((p) => ({ machineId: p.machineId, projectId: p.projectId }));
  if (!all[0]) {
    throw new ToolError(
      "invalid",
      "Import memory runs in one of this workspace's bots, and it has none yet. Everyone in this workspace can read what it writes.",
      NO_PROJECT_FIX,
      "no_project",
    );
  }
  const live = all.filter((r) => allows(caller, "operate", r.machineId));
  const first = live[0];
  if (!first) {
    throw new ToolError("forbidden", "Import memory runs on a bot's machine, and you operate none of this workspace's.", "Ask an owner or admin for Operate on a bot's machine, then try again.");
  }
  for (const r of live) if ((await node(tx, r.machineId)).can) return r;
  throw new ToolError(
    "machine_offline",
    `The bots' machine, ${first.machineId}, is offline or runs a fleetd too old for this.`,
    `Bring ${first.machineId} online with an up-to-date fleetd, then try again.`,
  );
}

/** No text column holds a NUL: it goes, and the rest of the entry is kept. */
const withoutNul = (text: string) => text.replaceAll("\u0000", "");

/** The turn's rules, and its message: the person's memory now and the export between two fences no paste can fake. */
async function importPrompts(tx: Tx, memory: string, text: string): Promise<[string, string]> {
  const fence = importFence();
  const rules = (await prompts(tx).current()).render("memory.import", { fence });
  return [rules, importMessage(memory, withoutNul(text), fence)];
}

/** Writes `entries` to the person's own memory as `remember` writes them, the more lasting kinds first. */
async function write(memory: Memory, tx: Tx, r: ProjectRef, person: PersonId | undefined, entries: Distilled[]): Promise<[MemoryImported[], MemorySkipped[]]> {
  const sorted = entries.map((e, i) => [e, i] as const).sort((a, b) => rank(a[0].kind) - rank(b[0].kind) || a[1] - b[1]);
  const t = userTarget(person);
  const added: MemoryImported[] = [];
  const skipped: MemorySkipped[] = [];
  const seen = new Set<string>();
  const skip = (text: string, why: MemoryImportSkip) => {
    if (entryOk(text)) skipped.push({ text, why });
  };
  // A refused write takes back only its own part: what came before it stays.
  const attempt = async (c: RememberCall) => {
    await tx`savepoint import_entry`;
    try {
      const wrote = await memory.remember(r, person, c);
      await tx`release savepoint import_entry`;
      return wrote;
    } catch (error) {
      await tx`rollback to savepoint import_entry`;
      if (error instanceof ToolError) return error;
      throw error;
    }
  };
  for (const [e] of sorted) {
    if (added.length >= IMPORT_ENTRIES_MAX) break;
    const text = clean(withoutNul(e.text));
    if (!text || seen.has(same(text))) continue;
    seen.add(same(text));
    const redacted = redact(text);
    if (redacted !== text) {
      skip(redacted, "secret");
      continue;
    }
    if ((await memory.read(t)).split("\n").some((l) => same(l) === same(text))) {
      skip(text, "duplicate");
      continue;
    }
    if (!entryOk(text)) continue;
    const old = e.replaces === undefined ? undefined : clean(withoutNul(e.replaces));
    const call: RememberCall = { scope: "user", text, ...(old && entryOk(old) ? { replaces: old } : {}) };
    let wrote = await attempt(call);
    // The entry it names isn't there as quoted: it goes in as a new one.
    if (wrote instanceof ToolError && call.replaces !== undefined) {
      const { replaces: _, ...plain } = call;
      wrote = await attempt(plain);
    }
    if (wrote instanceof ToolError) {
      if (wrote.code === "invalid") {
        skip(text, "full");
        continue;
      }
      throw wrote;
    }
    if (wrote.item) added.push({ text: wrote.item.text, ...(wrote.item.replaced === undefined ? {} : { replaced: wrote.item.replaced }) });
    else skip(text, "duplicate");
  }
  return [added, skipped.slice(0, IMPORT_ENTRIES_MAX)];
}

/** What the turn needs, read in one short transaction. */
type Prepared = { r: ProjectRef; person: PersonId | undefined; input: LaunchInput; options: LaunchOptions };

async function prepare(tx: Tx, team: string, call: Omit<Call, "tx">, you: You, text: string): Promise<Prepared> {
  const t = youTarget(you);
  if (!t) {
    throw new ToolError(
      "forbidden",
      "Imported memory goes into a person's own memory, and this key belongs to no person.",
      "Import from your own device (a human key from an invite or `fleetd pair`).",
    );
  }
  const person = t.person;
  const r = await place(tx, call.caller);
  const accounts = await nodeAccounts(tx, r.machineId);
  const account = launchAccount(await setup(tx), person === undefined ? { hub: true } : { person }, r.machineId, () => accounts);
  if (isRefusal(account)) throw new ToolError("invalid", account.message, account.fix);
  const memory = await Memory.of(tx, team, call.clock);
  const [systemPrompt, prompt] = await importPrompts(tx, await memory.read(t), text);
  let profile = "legacy";
  try {
    await tx`savepoint import_profile`;
    profile = await pickProfile(tx, call.clock, r, "agents");
    await tx`release savepoint import_profile`;
  } catch {
    await tx`rollback to savepoint import_profile`;
  }
  const input: LaunchInput = {
    projectId: r.projectId,
    prompt,
    systemPrompt,
    profile,
    // Its node asks for any tool, and refuses it: it has none.
    runtimeMode: "approval-required",
    title: "fleetd memory import",
    clientRequestId: `fleetd-memory-import:${team}:${person ?? "shared"}:${fenceNonce()}`,
  };
  const options: LaunchOptions = { role: "plain", mcp: { userServers: false, servers: [] }, onlyTools: [], ...(account === undefined ? {} : { claudeAccount: account }) };
  return { r, person, input, options };
}

/** `memory_import`: with no text, the prompt to copy; with the other assistant's answer, its entries in the caller's memory. */
export async function memoryImport(call: Omit<Call, "tx">, input: MemoryImportInput): Promise<MemoryImportOutput> {
  const { service, team, caller, clock } = call;
  requireHuman(caller, "memory_import");
  const text = input.text ?? "";
  const ready = await service.db.transaction(team, async (tx): Promise<{ empty: MemoryImportOutput } | { prepared: Prepared }> => {
    // The caller's own memory: their person's; the shared user.md on a team with no people; nobody's for a key with none.
    const you = await mine(tx, caller);
    if (!text.trim()) {
      const memory = await Memory.of(tx, team, clock);
      const t = youTarget(you);
      const empty: MemoryImportOutput = {
        prompt: await exportPrompt(tx),
        added: [],
        skipped: [],
        chars: t ? [...(await memory.read(t))].length : 0,
        cap: t ? memory.cap(t) : memory.caps.user,
        next: "Copy the prompt into your other assistant, then call again with its answer as text.",
      };
      return { empty };
    }
    return { prepared: await prepare(tx, team, call, you, text) };
  });
  if ("empty" in ready) return ready.empty;
  const { r, person, input: launching, options } = ready.prepared;
  let reply: string;
  try {
    reply = await turns(service).turn.run(service, team, r, person, launching, options);
  } catch (error) {
    throw new ToolError("failed", `The import didn't finish: ${(error as Error).message}.`, "Try again; nothing was added.");
  }
  const entries = parse(reply);
  if (!entries) throw new ToolError("failed", "The model's answer couldn't be read as memory entries. Nothing was added.", "Try again.");
  return await service.db.transaction(team, async (tx) => {
    const memory = await Memory.of(tx, team, clock);
    const [added, skipped] = await write(memory, tx, r, person, entries);
    if (added.length > 0) await memoryChanged(tx, clock, undefined, undefined, caller.name);
    const t = userTarget(person);
    const now = await memory.read(t);
    const cap = memory.cap(t);
    const full = skipped.filter((s) => s.why === "full").length;
    const next =
      added.length === 0 && full === 0
        ? "Nothing new to add: your memory already says it all."
        : full === 0
          ? `Added ${added.length} to your memory.`
          : `Added ${added.length} to your memory; ${full} more didn't fit under its cap of ${cap} characters (skipped, why full). Trim your memory, then import again to add them.`;
    return { prompt: await exportPrompt(tx), added, skipped, chars: [...now].length, cap, next };
  });
}
