// The first ring's self-check (D701), run by first-ring.yml after each edge build: a throwaway workspace and node on a
// GitHub runner (first-ring.sh sets them up from the build everyone may run) update themselves to the newest build the
// way every workspace does (`hub_update`), and the build passes (`rollout.yml action=pass`) once the workspace came up
// healthy on it and passed its self-check, and its node took it too. Nothing here is a machine of ours: no build waits
// on one that is off. A build that fails stays held, and the next build is checked by its own run. Run with bun from the
// repo root:
//
//   first-ring.ts plan <rollout.json> [build]
//       the build to check (the one named, else the newest listed that isn't halted or pulled; nothing when that one
//       already passed, unless FIRST_RING_DRY_RUN=1, a pull request's or a drill's run) and the build the workspace
//       starts on (the newest older one that passed the first ring and still may be run), as `key=value` lines for
//       $GITHUB_OUTPUT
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
const POLL_MS = 5_000;

const usable = (b: RolloutBuild) => b.haltedAt === undefined && b.pulledAt === undefined;

export type Plan =
  | { kind: "check"; build: RolloutBuild; from: RolloutBuild }
  | { kind: "none"; why: string };

/**
 * What a run checks in `r` (newest first): `named`, else the newest build anyone may take. A build already passed is
 * nothing to do unless `again` (a dry run checks the newest build all the same). It starts from the newest older build
 * that passed the first ring and may still be run, what most workspaces update from; else the newest older one at all.
 */
export function plan(r: Rollout, named: string | undefined, again: boolean): Plan {
  const build = named === undefined ? r.builds.find(usable) : r.builds.find((b) => b.build === named);
  if (build === undefined) return { kind: "none", why: named === undefined ? "no listed build may be taken" : `${named} isn't in rollout.json` };
  if (!usable(build)) return { kind: "none", why: `${build.build} is ${build.pulledAt !== undefined ? "pulled" : "halted"}` };
  if (build.hubPassedAt !== undefined && !again) return { kind: "none", why: `${build.build} already passed the first ring's self-check` };
  if (build.sha256[ASSET] === undefined) return { kind: "none", why: `${build.build} has no ${ASSET}` };
  const older = r.builds.slice(r.builds.indexOf(build) + 1).filter((b) => usable(b) && b.sha256[ASSET] !== undefined);
  const from = older.find((b) => b.passedAt !== undefined) ?? older[0];
  if (from === undefined) return { kind: "none", why: `no build before ${build.build} to update from` };
  return { kind: "check", build, from };
}

/** `plan` as $GITHUB_OUTPUT lines. */
export function planLines(p: Plan): string {
  if (p.kind === "none") return `check=false\nwhy=${p.why}\n`;
  const pinned = (b: RolloutBuild) => `${ASSET}-${b.sha256[ASSET]!.slice(0, 16)}`;
  return [
    "check=true",
    `build=${p.build.build}`,
    `version=${p.build.version}`,
    `commit=${p.build.commit}`,
    `from=${p.from.build}`,
    `from_version=${p.from.version}`,
    `from_asset=${pinned(p.from)}`,
    `from_sha256=${p.from.sha256[ASSET]}`,
    "",
  ].join("\n");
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
    await Bun.sleep(2_000);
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
  if (command === "plan" && args[0] !== undefined) {
    const p = plan(parseRollout(readFileSync(args[0], "utf8")), args[1] || undefined, process.env.FIRST_RING_DRY_RUN === "1");
    process.stdout.write(planLines(p));
  } else if (command === "check" && args.length === 3) {
    process.exit(await check(args[0]!, args[1]!, args[2]!));
  } else {
    console.error("usage: first-ring.ts plan <rollout.json> [build] | check <workspace url> <key file> <version>");
    process.exit(2);
  }
}
