// `fleetd update [--check] [--speed fast|steady] [--now]`, on src/update: replaces this binary, and the installer's copy
// when that is another file (src/update/copies.ts), with the build the rollout picks for this machine
// (src/update/rollout.ts, as its hub would: the hub's settings on this machine), whether or not a hub or node runs here,
// then restarts the hub and node services that run them: the hub at once, the node once its agents finish the step
// they're on (held meanwhile, node/hold), 2 minutes at most; `--now` doesn't wait. Another `fleetd` ahead of them on
// PATH, which a shell would run instead, it names with the line that fixes it. The desktop app's Update button does
// the same through the hub (`hub_update`).
//
// Not here: replacing the pre-Electron GPUI app, which no machine on this build has.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { claudeBinary, TESTED } from "../node/runner/claude.ts";
import { bringTo, RealClaude } from "../node/runner/install.ts";
import { VERSION } from "../shared/version.ts";
import { copiesOf, installerCopy, relinkLine, shadowing } from "../update/copies.ts";
import { ArgError, parse } from "./args.ts";
import { resolveHome } from "./common.ts";
import { usageText } from "./index.ts";
import { sendToNode, nodeSocketPath } from "./agent_mcp/socket.ts";
import { connectAs } from "./setup/doctor.ts";
import { hubInfo, versionShown } from "./versions.ts";

/** How often `fleetd update` looks at its node's agents again while it waits for them. */
const WAIT_POLL_MS = 2000;

export async function updateCommand(argv: string[]): Promise<number> {
  const v = parse(argv, { options: { check: "bool", speed: "str", channel: "str", now: "bool" }, positionals: false });
  if (v instanceof ArgError) {
    process.stderr.write(`fleetd: ${v.message}\n\n${usageText()}`);
    return 2;
  }
  try {
    return await run({
      check: v.flag("check"),
      ...(v.str("speed") === undefined ? {} : { speed: v.str("speed")! }),
      ...(v.str("channel") === undefined ? {} : { channel: v.str("channel")! }),
      now: v.flag("now"),
    });
  } catch (error) {
    process.stderr.write(`fleetd: ${(error as Error).message}\n`);
    return 1;
  }
}

/** The version the hub on this machine runs (`hub_info`), through the CLI's own key. */
async function askHub(): Promise<string | undefined> {
  try {
    const client = await connectAs(resolveHome(), "fleetd-update");
    const info = await hubInfo(client);
    return typeof info?.version === "string" ? info.version : undefined;
  } catch {
    return undefined;
  }
}

/** `args.speed`, else the edge/stable `--channel` or `FLEETD_CHANNEL` from before speeds, as a speed. */
function speedOf(args: { speed?: string; channel?: string }, parseSpeed: (n: string | undefined) => "fast" | "steady" | undefined) {
  const named = args.speed ?? args.channel ?? process.env.FLEETD_CHANNEL;
  const speed = parseSpeed(named);
  if (named !== undefined && speed === undefined) throw new Error(`unknown speed ${JSON.stringify(named)}: use fast or steady`);
  return speed;
}

/** Its exit code: 1 when a copy couldn't be replaced. `at`: the binary this runs as and the installer's copy, which a
 * test points elsewhere. */
export async function run(args: { check: boolean; speed?: string; channel?: string; now: boolean }, at?: { exe: string; installer: string }): Promise<number> {
  const { HttpFeed, baseUrl, checkedTo, cliAsset, installedExe, replaceFileFrom, retireHelper } = await import("../update/index.ts");
  const { choose, parseSpeed } = await import("../update/rollout.ts");
  const { pickerIn } = await import("../hub/update/index.ts");
  const { isHubService, services: servicesOf } = await import("../update/service.ts");
  const current = VERSION;
  const releaseBuild = process.env.FLEETD_VERSION !== undefined;
  const who = pickerIn(join(resolveHome(), "update"), speedOf(args, parseSpeed));
  // The build and its checksums from one read, so what installs below is the build this names.
  const c = await choose(new HttpFeed(baseUrl("edge")), who, current, Date.now());
  const cliLatest = c.kind === "move" ? c.to : undefined;
  const exe = at?.exe ?? installedExe();
  const copies = copiesOf(exe, at?.installer ?? installerCopy());
  const services = copies.flatMap(servicesOf).filter((s, i, all) => all.findIndex((t) => t.name === s.name) === i);
  const hub = services.some(isHubService) ? await askHub() : undefined;
  // An earlier update installed this binary, and the hub still runs the one before.
  const pending = hub !== undefined && cliLatest === undefined && hub !== current && hub !== "0.0.0" ? hub : undefined;
  const said = c.kind === "move" && c.back ? `${who.speed}; the build it runs was pulled` : who.speed;
  if (cliLatest !== undefined) console.log(`fleetd ${versionShown(current)} -> ${versionShown(cliLatest)} (${said})`);
  else if (c.kind === "stay" && c.newest === undefined) console.log(c.why);
  else if (c.kind === "stay" && c.why.startsWith("it runs the newest")) console.log(`fleetd ${versionShown(current)} is up to date (${who.speed})`);
  else if (c.kind === "stay" && c.why.startsWith("it runs a newer")) console.log(`fleetd ${versionShown(current)} is up to date: newer than the build going out to workspaces now (${who.speed})`);
  else if (c.kind === "stay") console.log(`fleetd ${versionShown(current)} stays: ${c.why} (${who.speed})`);
  if (pending !== undefined) console.log(`the workspace still runs ${versionShown(pending)}; a restart moves it to ${versionShown(current)}`);
  // A newer build installs whether or not a hub or node runs here (a laptop of a cloud workspace runs neither).
  const restartDue = services.length > 0 && (cliLatest !== undefined || pending !== undefined);
  if (args.check || (cliLatest === undefined && !restartDue)) {
    if (args.check && cliLatest !== undefined) console.log("run `fleetd update` to install");
    else if (args.check && pending !== undefined) console.log("run `fleetd update` to restart it");
    sayShadow(copies);
    return 0;
  }
  let stuck = 0;
  if (cliLatest !== undefined) {
    if (!releaseBuild) throw new Error("this fleetd is a local build; install a release with: curl -fsSL https://fleetd.sh | sh");
    for (const [i, copy] of copies.entries()) {
      try {
        // The first is downloaded and checked; the others are copies of it.
        if (i > 0) replaceFileFrom(copy, copies[0]!);
        else if (c.kind === "move") await checkedTo(c.feed, await c.sums(), cliAsset(), copy);
        // This build hosts sessions itself, so a Rust session host an older build kept beside it goes.
        retireHelper(copy);
      } catch (error) {
        const said = `replacing ${copy}: ${(error as Error).message}`;
        if (i === 0) throw new Error(said);
        console.error(`${said}; to run the updated one there instead: ${relinkLine(copy, copies[0]!)}`);
        stuck++;
        continue;
      }
      console.log(`updated ${copy} to ${versionShown(cliLatest)}`);
    }
  }
  if (restartDue) await restart(services, !args.now, copies[0]!);
  // This machine runs agents: its Claude Code goes to the version the installed build was tested with.
  if (cliLatest !== undefined && services.some((s) => !isHubService(s))) {
    const status = spawnSync(copies[0]!, ["update-claude"], { stdio: "inherit" });
    if (status.status !== 0) console.error("Claude Code wasn't brought to the version fleetd is tested with; `fleetd doctor` says more");
  }
  sayShadow(copies);
  return stuck > 0 ? 1 : 0;
}

/** Names the `fleetd` a shell runs instead of `copies`, its version and the line that makes it run theirs. */
function sayShadow(copies: string[]) {
  const shadow = shadowing(process.env.PATH ?? "", copies);
  if (shadow === undefined) return;
  const target = copies[0]!;
  let version = "";
  try {
    const out = spawnSync(shadow, ["--version"], { encoding: "utf8", timeout: 10_000 }).stdout?.trim().split("\n")[0];
    if (out) version = ` (${out})`;
  } catch {}
  console.error(
    `\`fleetd\` in your shell is ${shadow}${version}: fleetd didn't install it, so update leaves it as it is.\n` +
      `To run ${target} instead: ${relinkLine(shadow, target)}; then open a new shell`,
  );
}

/** Holds this machine's node's agents between steps and waits until none is mid-step, `deadlineMs` at most. */
async function waitForAgents(deadlineMs: number) {
  const socket = nodeSocketPath(process.env.FLEETD_NODE_SOCK);
  const started = Date.now();
  let said: number | undefined;
  for (;;) {
    let steps = 0;
    try {
      const answer = await sendToNode(socket, { t: "hold" }, 10_000, 0);
      steps = typeof answer.steps === "number" ? answer.steps : 0;
    } catch {}
    if (steps === 0) return;
    if (Date.now() - started >= deadlineMs) {
      console.log(`restarting fleetd's agents while ${steps} still mid-step: they carry on by themselves afterwards`);
      return;
    }
    if (said !== steps) {
      console.log(
        `waiting for ${steps} agent${steps === 1 ? "" : "s"} to finish ${steps === 1 ? "its" : "their"} step (at most ${Math.floor(deadlineMs / 60_000)} min; --now doesn't wait)`,
      );
      said = steps;
    }
    await Bun.sleep(WAIT_POLL_MS);
  }
}

/** Restarts `services`: the hub's at once, a node's once its agents finish their step when `wait`. Run as one of the
 * node's approved commands, the node restarts only once this command ended (`node restart --after`). */
async function restart(services: { name: string; unit: string }[], wait: boolean, exe: string) {
  const { isHubService, restart: restartOne, spawnOutside } = await import("../update/service.ts");
  const { DRAIN_MINUTES, drainIn } = await import("../hub/update/index.ts");
  const { APPROVED_RUN_ENV } = await import("../node/secrets/index.ts");
  const one = (s: { name: string; unit: string }) => {
    try {
      restartOne(s);
      console.log(`restarted ${s.name}`);
    } catch (error) {
      console.error(`${(error as Error).message}; restart ${s.name} yourself`);
    }
  };
  const hubs = services.filter(isHubService);
  const nodes = services.filter((s) => !isHubService(s));
  hubs.forEach(one);
  if (wait && nodes.length > 0) {
    const fallback = DRAIN_MINUTES * 60_000;
    let deadline = fallback;
    try {
      deadline = drainIn(resolveHome(), fallback);
    } catch {}
    await waitForAgents(deadline);
  }
  const approved = process.env[APPROVED_RUN_ENV] !== undefined;
  for (const s of nodes) {
    if (!approved) {
      one(s);
      continue;
    }
    try {
      spawnOutside(exe, ["node", "restart", "--after", String(process.pid)]);
      console.log(`${s.name} restarts once this command ends`);
    } catch (error) {
      console.error(`${(error as Error).message}; restart ${s.name} yourself`);
    }
  }
  console.log(
    "anything that was running carries on by itself: leads and agents resume in their threads, and the merge train takes up what it was merging",
  );
}

/** `fleetd update-claude`: brings this machine's Claude Code to the version this build was tested with, saying how it
 * went. Sessions already running finish on the version they started with. */
export async function runClaude(): Promise<number> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  try {
    const done = await bringTo(new RealClaude(claudeBinary(), env), TESTED);
    if (done.kind === "current") console.log(`Claude Code ${done.version} is the version fleetd is tested with`);
    else if (done.kind === "left") console.log(done.said);
    else console.log(`Claude Code ${done.from} -> ${done.to}: new sessions start on ${done.to}, running ones finish on ${done.from}`);
    return 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}
