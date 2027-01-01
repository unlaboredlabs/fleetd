// The first ring's self-check (D701), run by first-ring.yml once a build is listed: a throwaway workspace and node on a
// GitHub runner (first-ring.sh sets them up from the build everyone may run) update themselves to a listed build the
// way every workspace does (`hub_update`), and the build passes (`rollout.yml action=pass`) once the workspace came up
// healthy on it and passed its self-check, and its node took it too. Nothing here is a machine of ours: no build waits
// on one that is off. A build that fails stays held. Run with bun from the repo root:
//
//   first-ring.ts plan <rollout.json> <failed steps> [build]
//       the builds to check (`plan`; the one named alone, or with FIRST_RING_DRY_RUN=1, a pull request's or a drill's
//       run, the newest alone), each with the build its workspace starts on, as `checks=<JSON list>` for $GITHUB_OUTPUT.
//       <failed steps> is a file of the last day's failed runs' failed steps, one name a line
//   first-ring.ts check <workspace url> <key file> <version>
//       starts the workspace's update with an Admin key, follows it to its end across the restart, and exits 0 when it
//       passed (`judge`); what it found goes to $GITHUB_STEP_SUMMARY too
import { appendFileSync, readFileSync } from "node:fs";
import { McpClient } from "../../fleetd/src/cli/mcp_client.ts";
import type { UpdatePart, UpdateRun } from "../../fleetd/src/shared/contracts.ts";
import { parseRollout, type Rollout, type RolloutBuild } from "../../fleetd/src/update/rollout.ts";

/** The CLI the runner runs: its sha256 in rollout.json, and its file `<asset>-<first 16 hex digits>` in the build's release. */
export const ASSET = "fleetd-bun-linux-x64";
/** How long one update gets, from hub_update to its last part: the workspace's restart and self-check, then its node's. */
const RUN_MS = 25 * 60_000;
const POLL_MS = 1_000;

const usable = (b: RolloutBuild) => b.haltedAt === undefined && b.pulledAt === undefined;

/** How long after its publish a build nobody has checked still gets its check by itself: what waits for one (a pin of
 * the cloud on its commit) has long moved on by then. */
export const CATCH_UP_MS = 24 * 3_600_000;
/** The most builds one run checks; the next run takes the rest. */
export const AT_ONCE = 5;

/** One check: the build, and the one its workspace starts on, with that one's file and SHA-256. */
export type Check = { build: string; version: string; from: string; from_asset: string; from_sha256: string };
export type Plan = { checks: Check[]; why: string[] };

/** The builds a check found bad, out of the last day's failed runs' failed steps (first-ring.yml names the step). A run
 * that failed before or after it, or a dry run, says nothing about the build. */
export const failedIn = (steps: string[]): Set<string> => new Set(steps.flatMap((s) => /^Update them to (\S+) and check$/.exec(s)?.[1] ?? []));

/**
 * What a run checks in `r` (newest first): `named` alone; the newest alone for a dry run; else each build of the last
 * day that may be taken and that no check has passed or failed yet, newest first. Not only the newest: a build whose
 * own run ended badly, or that a newer one overtook, is out all the same, and the cloud's pin may be on it (0.9.851 on
 * Dec 25). One that failed is checked again only by hand. Each starts from the newest older build that passed the first
 * ring and may still be run, what most workspaces update from; else the newest older one at all.
 */
export function plan(r: Rollout, how: { named?: string; dry?: boolean; failed?: Set<string>; now: number }): Plan {
  const checks: Check[] = [];
  const why: string[] = [];
  const listed = r.builds.filter(usable);
  const wanted =
    how.named !== undefined
      ? r.builds.filter((b) => b.build === how.named)
      : how.dry
        ? listed.slice(0, 1)
        : listed.filter((b) => how.now - Date.parse(b.publishedAt) < CATCH_UP_MS);
  if (wanted.length === 0) why.push(how.named !== undefined ? `${how.named} isn't in rollout.json` : "no build of the last day may be taken");
  for (const b of wanted) {
    const older = r.builds.slice(r.builds.indexOf(b) + 1).filter((o) => usable(o) && o.sha256[ASSET] !== undefined);
    const from = older.find((o) => o.passedAt !== undefined) ?? older[0];
    if (!usable(b)) why.push(`${b.build} is ${b.pulledAt !== undefined ? "pulled" : "halted"}`);
    else if (b.hubPassedAt !== undefined && !how.dry) why.push(`${b.build} already passed the first ring's self-check`);
    else if (how.named === undefined && how.failed?.has(b.build)) why.push(`${b.build} failed the first ring's self-check, and stays held`);
    else if (b.sha256[ASSET] === undefined) why.push(`${b.build} has no ${ASSET}`);
    else if (from === undefined) why.push(`no build before ${b.build} to update from`);
    else if (checks.length === AT_ONCE) why.push(`${b.build} is left to the next run`);
    else checks.push({ build: b.build, version: b.version, from: from.build, from_asset: `${ASSET}-${from.sha256[ASSET]!.slice(0, 16)}`, from_sha256: from.sha256[ASSET]! });
  }
  return { checks, why };
}

export type Judged = { pass: true; words: string } | { pass: false; words: string };

const said = (p: UpdatePart) => `${p.name}: ${p.state}${p.message ? ` (${p.message})` : ""}`;

/**
 * How a finished update run went for the build `version`. It passes when the workspace runs it after its self-check
 * (its part `done`: up healthy, every machine relinked, a lead turn worked or none ran) and every node took it too
 * (`done`, or `current` when it already ran it). Claude Code's parts don't count: they don't come from the build.
 */
export function judge(run: UpdateRun, version: string): Judged {
  if (run.to !== version) return { pass: false, words: `the workspace went to ${run.to ?? "no build"}, not ${version}` };
  const hub = run.parts.find((p) => p.part === "hub");
  if (hub === undefined) return { pass: false, words: "the run has no part for the workspace" };
  if (hub.state !== "done") return { pass: false, words: `the workspace didn't pass its self-check: ${said(hub)}` };
  const nodes = run.parts.filter((p) => p.part === "node");
  if (nodes.length === 0) return { pass: false, words: "no node took part, so nothing relinked" };
  const bad = nodes.filter((p) => p.state !== "done" && p.state !== "current");
  if (bad.length > 0) return { pass: false, words: `a node didn't take it: ${bad.map(said).join("; ")}` };
  return { pass: true, words: `${said(hub)}; ${nodes.map(said).join("; ")}` };
}

type Status = { run?: UpdateRun; leftOver?: boolean };

/** One call on a fresh connection: the workspace restarts under an update, which drops the one before. */
async function call(url: string, key: string, tool: string, args: Record<string, unknown>): Promise<Status> {
  const client = await McpClient.connect(url, key, "first-ring", 15_000);
  const r = await client.callTool(tool, args, 15_000);
  if (r.isError) throw new Error(`${tool}: ${JSON.stringify(r.body)}`);
  return r.body as Status;
}

/** The worker first-ring.sh joins: live before the update starts, so the self-check waits for it to relink. */
export const NODE = "first-ring";
const LINK_MS = 3 * 60_000;
/** After its runner check answered: the session subscription the workspace sent before it has its answer too. */
const SETTLE_MS = 10_000;

type Machine = { machineId: string; status: string; nodeVersion: string; degradedCause?: string };

/**
 * The worker's link is live for an update: linked, and past "starting". The workspace writes every machine degraded
 * (starting) at its welcome, before its session subscription (`liveSince`, what an update takes a node part from) is
 * live, and an update started then skips the node as offline. Its runner check, sent on the same link after the
 * subscription, ends "starting": online, or degraded for another cause (the stand-in claude isn't logged in).
 */
export const linked = (m: Machine | undefined): boolean => m !== undefined && m.status !== "offline" && m.degradedCause !== "starting";

async function waitLinked(url: string, key: string): Promise<Machine> {
  const end = Date.now() + LINK_MS;
  for (;;) {
    const s = (await call(url, key, "fleetd_status", {}).catch(() => ({}))) as { machines?: Machine[] };
    const node = s.machines?.find((m) => m.machineId === NODE);
    if (linked(node)) return node!;
    if (Date.now() > end) throw new Error(`${NODE} wasn't linked within ${LINK_MS / 60_000} minutes: ${JSON.stringify(s.machines ?? [])}`);
    await Bun.sleep(500);
  }
}

async function check(url: string, keyFile: string, version: string): Promise<number> {
  const key = readFileSync(keyFile, "utf8").trim();
  await waitLinked(url, key);
  await Bun.sleep(SETTLE_MS);
  const node = await waitLinked(url, key);
  console.log(`${NODE} is ${node.status}${node.degradedCause ? ` (${node.degradedCause})` : ""} on ${node.nodeVersion}`);
  const started = await call(url, key, "hub_update", { now: true });
  const id = started.run?.id;
  if (id === undefined) throw new Error(`hub_update started no run: ${JSON.stringify(started)}`);
  console.log(`update ${id} started`);
  const end = Date.now() + RUN_MS;
  let last = "";
  let run: UpdateRun | undefined;
  for (;;) {
    const s = await call(url, key, "hub_update_status", {}).catch((e: unknown) => {
      // Mid-restart: nobody answers for a moment.
      console.log(`  (no answer: ${(e as Error).message})`);
      return undefined;
    });
    if (s?.run?.id === id) {
      run = s.run;
      const now = s.run.parts.map(said).join("; ");
      if (now !== last) console.log(`  ${now}`);
      last = now;
      if (s.run.finishedAt !== undefined || s.leftOver === true) break;
    }
    if (Date.now() > end) break;
    await Bun.sleep(POLL_MS);
  }
  const j: Judged =
    run === undefined
      ? { pass: false, words: "the workspace never said how its update went" }
      : run.finishedAt === undefined
        ? { pass: false, words: `the update didn't finish within ${RUN_MS / 60_000} minutes: ${last}` }
        : judge(run, version);
  const line = `${version} ${j.pass ? "passed" : "failed"} the first ring's self-check: ${j.words}`;
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  return j.pass ? 0 : 1;
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "plan" && args[0] !== undefined && args[1] !== undefined) {
    const p = plan(parseRollout(readFileSync(args[0], "utf8")), {
      named: args[2] || undefined,
      dry: process.env.FIRST_RING_DRY_RUN === "1",
      failed: failedIn(readFileSync(args[1], "utf8").split("\n")),
      now: Date.now(),
    });
    for (const w of p.why) console.error(w);
    process.stdout.write(`checks=${JSON.stringify(p.checks)}\n`);
  } else if (command === "check" && args.length === 3) {
    process.exit(await check(args[0]!, args[1]!, args[2]!));
  } else {
    console.error("usage: first-ring.ts plan <rollout.json> <failed steps> [build] | check <workspace url> <key file> <version>");
    process.exit(2);
  }
}
