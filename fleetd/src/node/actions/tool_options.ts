// The flags and variables an admin gave each coding tool (Settings › AI & models › Flags and variables), on this
// machine: what was saved in `<node home>/tool-options/state.json`, each variable's value in a file of its own beside it,
// sealed to this machine on the way and kept as the accounts' keys are (./accounts.ts).
//
// A start uses them only once one real start (../runner/tool_start.ts) took them with this very program: a tool that was
// updated is asked again. What it no longer takes is left out, the session starts without it, and its summary says what
// was left out, for people to see. So a wrong flag or variable never stops a bot.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ToolOptions, ToolOptionsAsk, ToolOptionsCall, ToolOptionsStart, ToolOptionsTold, ToolProof } from "../../shared/tool_options.ts";
import { codingToolName, type CodingToolId, flagName, flagsProblem, isCodingTool, secretValue, type ToolFlag, variableProblem } from "../../shared/tool_options.ts";
import { mkdirPrivate } from "../config.ts";
import type { NodeBoxKey } from "../identity.ts";
import { launchOf, programOf, type Start, startOnce, type Variables } from "../runner/tool_start.ts";
import { fingerprintOf, inOrder, writeAtomic, writeFresh, writeKept } from "../secrets/files.ts";
import { type Env, nowIso } from "../util.ts";
import { applySecret, opened, readSecret } from "./accounts.ts";

const DIR = "tool-options";
const STATE = "state.json";
const SESSION_FILE = "tool-variables.json";
const AT_ONCE = 4;
/** Finding which of many a tool refuses: past this, those not tried yet are left out too. */
const SIFT_MS = 60_000;
/** What was refused is asked again after a day: a machine out of memory refuses too. */
const ASK_AGAIN_MS = 24 * 3_600_000;

/** What the options' and the values' changes are in order under: forgetting a value never takes one that came after. */
const changes = (home: string) => `options ${join(home, DIR)}`;

/** What errors call a variable's value. */
export const toolVariableShown = (tool: CodingToolId, name: string) => `value of ${codingToolName(tool)}'s ${name}`;

/** Two names that differ only in case are two files, on a Mac's disk too. */
const fileName = (name: string) => `${createHash("sha256").update(name).digest("hex").slice(0, 32)}.json`;
function fileOf(home: string, tool: CodingToolId, name: string): string {
  if (!isCodingTool(tool)) throw new Error("not a coding tool fleetd runs");
  return join(home, DIR, tool, fileName(name));
}

export const toolVariable = (home: string, tool: CodingToolId, name: string): string | undefined => readSecret(fileOf(home, tool, name), toolVariableShown(tool, name))?.value;

export async function applyToolVariable(home: string, tool: CodingToolId, name: string, set: { sealed?: string } | undefined, boxKey: NodeBoxKey | undefined): Promise<string | undefined> {
  const problem = set === undefined ? undefined : variableProblem(name);
  if (problem !== undefined) throw new Error(problem.text);
  const file = fileOf(home, tool, name);
  return inOrder(changes(home), () => applySecret(file, toolVariableShown(tool, name), set, boxKey));
}

const parsed = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};
const saved = (home: string): ToolOptions[] => parsed<{ tools: ToolOptions[] }>(join(home, DIR, STATE))?.tools ?? [];

/** Keeps `tools` as every tool's options, and forgets the values of the variables they no longer name: also those
 * removed while this machine was away. Off the event loop: the workspace sends them again at each link. */
export const applyToolOptions = (home: string, tools: ToolOptions[]): Promise<void> =>
  inOrder(changes(home), async () => {
    const dir = join(home, DIR);
    if (tools.length === 0 && !existsSync(dir)) return;
    await writeKept(join(dir, STATE), `${JSON.stringify({ tools })}\n`);
    for (const tool of await readdir(dir, { withFileTypes: true })) {
      if (!tool.isDirectory()) continue;
      const kept = new Set(tools.find((t) => t.tool === tool.name)?.variables.map(fileName));
      for (const file of await readdir(join(dir, tool.name))) if (!kept.has(file) && !file.startsWith(".")) await rm(join(dir, tool.name, file), { force: true });
    }
  });

type Options = { flags: ToolFlag[]; variables: Variables };
const namesOf = (flags: readonly ToolFlag[]) => flags.map(([word]) => flagName(word!));

/** One program and one set of options: a program that was updated, options that changed, or fleetd starting the tool
 * another way make another. `anywhere`: the same on every computer that has the program there, whenever it got it. */
function keyOf(tool: CodingToolId, program: string, { flags, variables }: Options, anywhere = false): string {
  const real = realpathSync(program);
  const { mtimeMs, size } = statSync(real);
  return createHash("sha256").update(JSON.stringify([real, anywhere ? 0 : mtimeMs, size, launchOf(tool, "", {}, "").args, flags, variables.map(([name, value]) => [name, fingerprintOf(value)])])).digest("hex");
}

const proofFile = (home: string, tool: CodingToolId) => join(home, DIR, `proved-${tool}.json`);
const proved = (home: string, tool: CodingToolId, key: string, dropped: ToolProof["dropped"]) => writeAtomic(proofFile(home, tool), `${JSON.stringify({ key, at: Date.now(), dropped } satisfies ToolProof)}\n`);
const NONE: ToolProof["dropped"] = { flags: [], variables: [] };

/** What `take` refuses of `options`; undefined when the tool doesn't start without them either, so they aren't why. */
async function sift(options: Options, take: (o: Options) => Promise<boolean>): Promise<ToolProof["dropped"] | undefined> {
  if (await take(options)) return NONE;
  if (!(await take({ flags: [], variables: [] }))) return undefined;
  // A machine too busy to answer in time once isn't a flag the tool refuses.
  if (await take(options)) return NONE;
  const until = Date.now() + SIFT_MS;
  const alone: Options[] = [...options.flags.map((flag) => ({ flags: [flag], variables: [] })), ...options.variables.map((v) => ({ flags: [], variables: [v] }))];
  const kept = new Set<Options>();
  const queue = [...alone];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let one = queue.shift(); one !== undefined && Date.now() < until; one = queue.shift()) if (await take(one)) kept.add(one);
    }),
  );
  const flags = alone.filter((o) => kept.has(o)).flatMap((o) => o.flags);
  const variables = alone.filter((o) => kept.has(o)).flatMap((o) => o.variables);
  // Each taken alone, refused together: the flags go first, then everything.
  const tries: Options[] = [{ flags, variables }, { flags: [], variables }, { flags: [], variables: [] }];
  let left = tries.at(-1)!;
  for (const o of tries.slice(0, -1)) {
    if (o.flags.length + o.variables.length === 0 || !(await take(o))) continue;
    left = o;
    break;
  }
  return {
    flags: options.flags.flatMap((flag, i) => (left.flags.includes(flag) ? [] : [i])),
    variables: options.variables.filter((v) => !left.variables.includes(v)).map(([name]) => name),
  };
}

const settled = (p: ToolProof) => p.dropped.flags.length + p.dropped.variables.length === 0 || Date.now() - p.at < ASK_AGAIN_MS;
const proving = new Map<string, Promise<ToolProof["dropped"] | undefined>>();

/** What `program` refuses of `options`, asked once for each program and set, however many sessions start on them. */
function refused(home: string, tool: CodingToolId, program: string, env: Env, options: Options, start: Start): Promise<ToolProof["dropped"] | undefined> {
  const key = keyOf(tool, program, options);
  const known = parsed<ToolProof>(proofFile(home, tool));
  if (known?.key === key && settled(known)) return Promise.resolve(known.dropped);
  const underway = proving.get(key);
  if (underway) return underway;
  const run = sift(options, async (o) => (await start(tool, program, env, o.flags, o.variables)) === undefined)
    .then((dropped) => {
      if (dropped) proved(home, tool, key, dropped);
      return dropped;
    })
    .finally(() => proving.delete(key));
  proving.set(key, run);
  return run;
}

/** A session's start with the options of its tool: the flags and variables to use, and what its summary says of them. */
export type Given = Options & { start?: ToolOptionsStart };

/** The options `tool` starts a session with here; none when an admin gave it none. Never throws: whatever is wrong with
 * them, the session starts. */
export async function optionsFor(home: string, tool: CodingToolId, claudeBin: string, env: Env, start: Start = startOnce, program = programOf): Promise<Given> {
  const none: Given = { flags: [], variables: [] };
  const given = saved(home).find((t) => t.tool === tool);
  if (given === undefined || given.flags.length + given.variables.length === 0) return none;
  const said = (dropped: string[], missing: string[]): ToolOptionsStart => ({ tool, dropped: [...new Set(dropped)], missing, at: nowIso() });
  try {
    // One that became fleetd's own since it was saved is the tool's no more.
    const flags = given.flags.filter((flag) => flagsProblem(tool, [flag]) === undefined);
    const own = [...namesOf(given.flags.filter((flag) => !flags.includes(flag))), ...given.variables.filter((name) => variableProblem(name) !== undefined)];
    const missing: string[] = [];
    const variables: Variables = [];
    for (const name of given.variables) {
      if (own.includes(name)) continue;
      let value: string | undefined;
      try {
        value = toolVariable(home, tool, name);
      } catch {}
      if (value === undefined) missing.push(name);
      else variables.push([name, value]);
    }
    if (flags.length + variables.length === 0) return { ...none, start: said(own, missing) };
    let at: string;
    try {
      at = await program(tool, claudeBin);
    } catch {
      return none; // The start itself says why the tool isn't there.
    }
    const dropped = (await refused(home, tool, at, env, { flags, variables }, start)) ?? NONE;
    return {
      flags: flags.filter((_, i) => !dropped.flags.includes(i)),
      variables: variables.filter(([name]) => !dropped.variables.includes(name)),
      start: said([...own, ...namesOf(flags.filter((_, i) => dropped.flags.includes(i))), ...dropped.variables], missing),
    };
  } catch (error) {
    console.warn(`${nowIso()} WARN a tool starts without its flags and variables {"tool":"${tool}","error":${JSON.stringify((error as Error).message)}}`);
    return { ...none, start: said([...namesOf(given.flags), ...given.variables], []) };
  }
}

/** One real start with options an admin is about to save: why it failed, in the tool's words; nothing when it started. */
export async function tryToolOptions(
  ctx: { home: string; boxKey?: NodeBoxKey | undefined; claudeBin: string; env: Env },
  call: Extract<ToolOptionsCall, { op: "tool_try" }>,
  start: Start = startOnce,
  program = programOf,
): Promise<{ failure?: string; notHere?: true }> {
  const { tool, flags } = call;
  if (!isCodingTool(tool)) throw new Error("not a coding tool fleetd runs");
  const variables = call.variables.map((v): [string, string] => {
    const value = v.sealed === undefined ? toolVariable(ctx.home, tool, v.name) : opened(v.sealed, toolVariableShown(tool, v.name), ctx.boxKey);
    if (value === undefined) throw new Error(`this machine doesn't hold the ${toolVariableShown(tool, v.name)}`);
    return [v.name, value];
  });
  let at: string;
  try {
    at = await program(tool, ctx.claudeBin);
  } catch (error) {
    return { failure: (error as Error).message, notHere: true };
  }
  const failed = await tried(tool, at, ctx.env, { flags, variables }, start);
  if (failed) return failed;
  mkdirPrivate(join(ctx.home, DIR));
  proved(ctx.home, tool, keyOf(tool, at, { flags, variables }), NONE);
  return {};
}

/** One start of `program` with `options`: why it failed, and whether it does without them too. */
async function tried(tool: CodingToolId, program: string, env: Env, { flags, variables }: Options, start: Start): Promise<{ failure: string; notHere?: true } | undefined> {
  const said = await start(tool, program, env, flags, variables);
  if (said === undefined) return undefined;
  const bare = await start(tool, program, env, [], []);
  return bare === undefined ? { failure: said } : { failure: `${codingToolName(tool)} doesn't start here without them either: ${bare}`, notHere: true };
}

/** The same on one of fleetd cloud's computers, where the cloud keeps the proof: a trial of options about to be saved, or
 * what the program there refuses of those saved, asked again only when none of `ask.proofs` is of this program and set. */
export async function answerAsk(ask: ToolOptionsAsk, env: Env, start: Start = startOnce): Promise<ToolOptionsTold> {
  const { tool, flags, variables } = ask;
  if (!isCodingTool(tool)) throw new Error("not a coding tool fleetd runs");
  const program = Bun.which(ask.program, { PATH: env["PATH"] ?? "" });
  // The session's own start says why the tool isn't there.
  if (program === null) return ask.trial ? { failure: `${codingToolName(tool)} isn't on this computer`, notHere: true } : {};
  const options: Options = { flags, variables };
  const key = keyOf(tool, program, options, true);
  const proof = (dropped: ToolProof["dropped"]): ToolOptionsTold => ({ proof: { key, at: Date.now(), dropped } });
  if (ask.trial) return (await tried(tool, program, env, options, start)) ?? proof(NONE);
  const known = ask.proofs?.find((p) => p.key === key && settled(p));
  if (known) return { proof: known };
  const dropped = await sift(options, async (o) => (await start(tool, program, env, o.flags, o.variables)) === undefined);
  return dropped === undefined ? {} : proof(dropped);
}

/** `fleetd tool-options <file>` (`answerAsk`). */
export async function main(argv: string[]): Promise<number> {
  const [file] = argv;
  if (file === undefined) return 2;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } finally {
    rmSync(file, { force: true });
  }
  console.log(JSON.stringify(await answerAsk(JSON.parse(text) as ToolOptionsAsk, process.env as Env)));
  return 0;
}

/** Keeps in the session's folder the secret values its tool started with, which are masked in all it reads and says; the
 * file goes with the last of them. */
export async function keepSessionVariables(dir: string, variables: Variables): Promise<void> {
  const file = join(dir, SESSION_FILE);
  const masked = variables.filter(([name, value]) => secretValue(name, value));
  if (masked.length === 0) await rm(file, { force: true });
  else await writeFresh(file, JSON.stringify(masked));
}
export const sessionVariables = (dir: string): Variables => parsed<Variables>(join(dir, SESSION_FILE)) ?? [];
