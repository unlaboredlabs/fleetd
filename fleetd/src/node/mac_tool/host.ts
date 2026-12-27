// The agents' Mac's node (jobs.rs): each `mac_call` from the hub is one
// sealed step of an agent's, opened with this node's box key, checked (sealed for the session the hub names, lately,
// never before), and run in that agent's own folder under `<home>/mac/<task or session>/`: its `repo/` checked out
// from the project's mirror, its jobs, the files it put and pulls. The answer goes back sealed with the step's key.
//
// iOS simulators (`sim_start`, `sim_end`) are node/device/ios's (sims.ts), set here as `sims` where the Mac has them;
// a `sim_start`'s frame carries the screen the hub made for the simulator it lends (sim_screen.ts).
// On a Mac that runs agents itself (`own`, its machine's id), its own agents' steps carry their worktree: their jobs
// run there, with no push, and their pulls read from it; a step from any other machine never names one.
// What agents do on the Mac goes to the menu bar (`activity`, ./activity.ts). A task's folder goes, with its snapshot
// in the mirror, only once the hub says the task ended (`ended`) and its jobs have ended. Only non-task sessions'
// folders age out or go with the build caches while the disk is short (`relieve`); a quiet task gives up only build
// output it can make again, and only while a build has no room (`freeOutput`, ./output.ts). A
// step that writes waits for that and is refused under FLOOR (`room`), never left to die on a full disk.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { lstat, open, readdir, rm, rmdir, stat } from "node:fs/promises";
import { dirname, basename, isAbsolute, join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { ToolError } from "../../shared/errors.ts";
import { homeVars, prepareAgentHome } from "../agent_home.ts";
import { errnoName, exec, homeDir, inTurn } from "../util.ts";
import { shareCheckout } from "../worktree/clone.ts";
import { storageAt } from "../storage.ts";
import { type Activity, clipCommand, type JobActivity, type SimActivity } from "./activity.ts";
import type { MacSims } from "../device/ios/sims.ts";
import type { MacPhone } from "../device/ios/phone.ts";
import type { MacCaller, MacCallFrame, MacResultFrame, McpToolError, SimScreen } from "../../shared/screens_wire.ts";
import {
  type Answer,
  type Done,
  type Envelope,
  LOGS_MAX,
  type MacEnv,
  type MacJob,
  PIECE,
  PULL_MAX,
  PUSH_MAX,
  safePart,
  sealAnswer,
  SKEW_MS,
  splitRaw,
  type Step,
} from "./protocol.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { type JobSpec, masker, type Rm } from "./job.ts";
import { endPrograms, foldersOf, inUse, leftBy, type Program } from "./leftovers.ts";
import { clearOutput, emptyLogs, outputOf, REBUILDABLE_CACHES, refusal, removeEndedFolder, SIMULATOR_LOGS } from "./output.ts";
import { BUILD_ROOM, FLOOR, freeBytes, HOLDERS_FRESH, JOB_ENV, LOW_FREE, readHolders } from "./disk.ts";

export { FLOOR, LOW_FREE, REBUILDABLE_CACHES };

/** A non-task session's folder untouched for this many days goes, as does a build of Xcode's own DerivedData. */
export const FOLDER_DAYS = 3;
/** ...until it has this much free again, so one freed cache doesn't leave it at the edge for the next build. */
export const ROOM_FREE = 50e9;
/** A cache touched within this long may be a build's that runs now: it is never freed for room. */
export const CACHE_IDLE = 3600_000;
/** What a sweep asks macOS to free of its search index, and how long to leave it after an ask that freed next to nothing. */
export const PURGE = 5e9;
export const PURGE_AGAIN = 6 * 3600_000;
/** An ended task's folder a step used within this long stays until the hub's next word: the task may have gone on. */
export const ENDED_QUIET = 10 * 60_000;
/** An ended task's own job still running with no mac step from it for this long is a leftover (three ended tasks'
 * fixture servers kept 10 GB for a day on Dec 22): its folder's removal stops it. A shorter wait (a Monitor's, 30
 * minutes at most, whose wake goes on with the task) keeps it. */
export const ENDED_JOBS_QUIET = CACHE_IDLE;
/** An ended task's programs that something else is connected to run on this long, from the first sweep that found it. */
export const USED_GRACE = 60 * 60_000;
/** A folder macOS refuses to remove is tried again this long after. */
export const REFUSED_AGAIN = 24 * 60 * 60_000;
/** The finished jobs whose logs an agent keeps on the Mac; an older one's goes as a new one starts. */
export const JOBS_KEPT = 20;
/** A job's log stops growing here (its command runs on), so one chatty job can't fill the disk. */
export const LOG_MAX = 256 * 2 ** 20;
/** In a folder freed for room (`relieve`): the agent's pushed work went, so its next job waits for a push. */
export const FREED = ".freed";
/** In a task's folder: the build output freed for room there, which its next job's log says first. */
export const OUTPUT_FREED = ".output-freed";
/** In an ended task's folder: macOS refused to remove what is left there, last when this file was written. */
const REFUSED = ".refused";
/** A foreground job nobody followed for this long ends: its agent stopped waiting for it. */
export const FOREGROUND_IDLE = 60_000;
/** How long `logs` waits for output while the job runs. */
export const LOGS_WAIT = 10_000;
/** The most jobs one agent has running at once. */
export const RUNNING_MAX = 16;
const KILL_GRACE = 5_000;
const HAVE_MAX = 50;
/** The variables a job keeps from the node's own environment; every other is left out. */
const KEPT = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "DEVELOPER_DIR"];
const HOMEBREW_BINS = ["/opt/homebrew/bin", "/usr/local/bin"];

/**
 * Each agent's builds keep their own DerivedData on the agents' Mac, which goes with its folder. A build with no
 * action named (`xcodebuild -workspace … -scheme …`, as `expo run:ios` runs it) builds too: before it counted, those
 * filled Xcode's own DerivedData, which nothing swept (24 GB on Nov 22). Only a line that reads or exports, never
 * builds, goes on as it was.
 *
 * A build waits its turn for one of the Mac's build slots (`$FLEETD_MAC_BUILD_SLOT`, `macBuilds`) and uses its share
 * of the Mac's cores (`-jobs $FLEETD_MAC_BUILD_JOBS`, unless the line names its own): on Nov 26 eight builds at once,
 * each on every core, kept 152 compilers running and the Mac's load between 300 and 470.
 *
 * A `test-without-building` builds nothing: it runs tests already built, for as long as they run, and agent-device
 * starts its XCTest runner as one that lives for the agent's whole simulator session. It goes on at once, never in a
 * slot: on Dec 1 an idle driver's runner held one of the Mac's two build slots for its session, and other agents'
 * builds (and the driver's own) waited behind it. Its build (`build-for-testing`) waits its turn and lets go as it ends.
 */
const buildArgs = (tool: string) => `
# fleetd: each agent's builds keep their own DerivedData on the agents' Mac ($FLEETD_MAC_DERIVED_DATA), and wait
# their turn for one of its build slots.
dd_supported=
compiles=
runs=
settings=
own=
jobs=
dd_next=
dd_path=
for a in "$@"; do
  if [ -n "$dd_next" ]; then
    dd_path="$a"
    dd_next=
    continue
  fi
  case "$a" in
    -list|-version|-showsdks|-showdestinations|-showTestPlans|-license|-checkFirstLaunchStatus|-runFirstLaunch|-downloadPlatform|-downloadAllPlatforms|-importPlatform|-exportArchive|-exportNotarizedApp|-exportLocalizations|-importLocalizations|-create-xcframework|-find-executable|-find-library|-usage|-help|-h)
      exec ${tool} "$@" ;;
    -showBuildSettings)
      settings=1 ;;
    -derivedDataPath)
      own=1; dd_next=1 ;;
    -jobs)
      jobs=1 ;;
    test-without-building)
      runs=1 ;;
    build|build-for-testing|test|analyze|archive|clean|docbuild|-resolvePackageDependencies)
      compiles=1 ;;
    -scheme|-xctestrun|-testProductsPath)
      dd_supported=1 ;;
  esac
done
if [ -n "$dd_path" ] && [ -n "$FLEETD_MAC_DIR" ]; then
  case "$dd_path" in
    /*) dd_abs="$dd_path" ;;
    *) dd_abs="$PWD/$dd_path" ;;
  esac
  printf '%s\\n' "$dd_abs" >> "$FLEETD_MAC_DIR/.derived-data" 2>/dev/null || true
fi
if [ -n "$dd_supported" ] && [ -z "$own" ]; then
  set -- "$@" -derivedDataPath "$FLEETD_MAC_DERIVED_DATA"
fi
# Its settings, read where its builds go (expo run:ios finds the app by them), never wait for a slot.
[ -z "$settings" ] || exec ${tool} "$@"
# Tests already built (agent-device's XCTest runner, for its whole session) build nothing: never in a slot.
[ -z "$runs" ] || [ -n "$compiles" ] || exec ${tool} "$@"
[ -n "$jobs" ] || [ -z "$FLEETD_MAC_BUILD_JOBS" ] || set -- "$@" -jobs "$FLEETD_MAC_BUILD_JOBS"
[ -z "$FLEETD_MAC_BUILD_SLOT" ] || exec "$FLEETD_MAC_BUILD_SLOT" ${tool} "$@"
exec ${tool} "$@"
`;

export const XCODEBUILD = `#!/bin/sh${buildArgs("/usr/bin/xcodebuild")}`;

/**
 * The lent simulators all live in Xcode's default set (so xctrace sees them), where simctl's `booted` is any agent's
 * booted one: on Dec 3 one agent's `xcrun simctl install booted …` replaced another agent's app mid-session. In a job,
 * `booted` is the agent's own simulator (`$FLEETD_MAC_SIM`), and refused while it holds none; `all` is refused where
 * it would shut down, erase or delete every agent's. `simctl list … booted` only reads, and every other tool (xctrace,
 * clang, …) goes as it is.
 */
export const XCRUN = `#!/bin/sh
# fleetd: in a job on the agents' Mac, simctl's "booted" is this agent's own simulator ($FLEETD_MAC_SIM), never another agent's.
if [ "$1" = xcodebuild ] && [ -n "$FLEETD_MAC_BUILD_SLOT" ]; then
  shift
  exec "$FLEETD_MAC_DIR/bin/xcodebuild" "$@"
fi
at=xcrun
skip=
sub=
sim_set=
index=0
boot=
for a in "$@"; do
  shift
  if [ -n "$skip" ]; then
    if [ "$skip" = set ]; then sim_set="$a"; fi
    skip=
  else
    case "$at" in
      xcrun)
        case "$a" in
          -sdk|--sdk|-toolchain|--toolchain) skip=1 ;;
          -f|-find|--find) at=other ;;
          -*) ;;
          xcodebuild) at=xcodebuild ;;
          simctl) at=simctl ;;
          *) at=other ;;
        esac ;;
      simctl)
        case "$a" in
          --set) skip=set ;;
          --profiles) skip=1 ;;
          -*) ;;
          *) sub="$a"; sub_index=$index; at=device ;;
        esac ;;
      device)
        case "$sub:$a" in
          list:*|help:*) ;;
          bootstatus:-b) boot=1 ;;
          *:booted)
            if [ -z "$FLEETD_MAC_SIM" ]; then
              echo 'xcrun simctl: "booted" is any agent'"'"'s simulator on the agents'"'"' Mac and you hold none: mac sim start, then name yours as "$FLEETD_MAC_SIM"' >&2
              exit 64
            fi
            a="$FLEETD_MAC_SIM" ;;
          shutdown:all|erase:all|delete:all)
            echo 'xcrun simctl: "all" is every agent'"'"'s simulator on the agents'"'"' Mac: name yours as "$FLEETD_MAC_SIM" (mac sim end ends it)' >&2
            exit 64 ;;
        esac ;;
    esac
  fi
  set -- "$@" "$a"
  index=$((index + 1))
done
if [ -n "$FLEETD_MAC_BUILD_SLOT" ]; then
  if [ "$at" = xcodebuild ]; then
    ${buildArgs("/usr/bin/xcrun")}
  fi
  if [ "$sub" = boot ] || [ -n "$boot" ]; then
    exec "$FLEETD_MAC_BUILD_SLOT" --mac-boot "$sub_index" /usr/bin/xcrun "$@"
  fi
fi
if [ "$sub" = create ] || [ "$sub" = clone ]; then
  out=$(/usr/bin/xcrun "$@")
  rc=$?
  [ -n "$out" ] && printf '%s\\n' "$out"
  if [ "$rc" -eq 0 ] && [ -n "$FLEETD_MAC_DIR" ]; then
    udid=$(printf '%s\\n' "$out" | tail -n 1 | tr -d '\\r')
    case "$udid" in
      ????????-????-????-????-????????????)
        set_abs="$sim_set"
        case "$set_abs" in
          ""|/*) ;;
          *) set_abs="$PWD/$set_abs" ;;
        esac
        printf '%s\\t%s\\n' "$set_abs" "$udid" >> "$FLEETD_MAC_DIR/.sims" 2>/dev/null || true ;;
    esac
  fi
  exit "$rc"
fi
exec /usr/bin/xcrun "$@"
`;
/** The Tailscale app's own command: a job's line that names it by its path gets the `tailscale` wrapper (`shellLine`). */
export const TAILSCALE_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
/**
 * The Mac's Tailscale is the person's, and every agent's way to servers on the tailnet: on Dec 4 an agent's
 * `Tailscale status`, run while it was disconnected, started it and then left it stopped (WantRunning=false), so the
 * Mac stayed off the tailnet. In a job, Tailscale's command only reads (status, ip, version, whois, ping, netcheck:
 * none changes it while it is connected, checked on the Mac), and only while macOS says its VPN is connected; every
 * other subcommand (up, down, set, login, logout, switch…) is refused in one line. Without the app, Homebrew's
 * `tailscale` gets the same reads.
 */
export const TAILSCALE = `#!/bin/sh
# fleetd: in a job on the agents' Mac, Tailscale's command only reads, and only while it is connected: it never changes the Mac's Tailscale.
case "$1" in
  status|ip|version|whois|ping|netcheck) ;;
  *)
    echo "tailscale\${1:+ $1}: refused in mac run: the agents' Mac's Tailscale is the person's, and only status, ip, version, whois, ping and netcheck leave it as it is" >&2
    exit 64 ;;
esac
app=${TAILSCALE_APP}
if [ -x "$app" ]; then
  /usr/sbin/scutil --nc list 2>/dev/null | grep -q '(Connected).*io\\.tailscale\\.ipn' && exec "$app" "$@"
  echo "tailscale: Tailscale isn't connected on the agents' Mac, and its command would leave it stopped for every agent: the person connects it at the Mac (fleetd doctor says how)" >&2
  exit 1
fi
for t in /opt/homebrew/bin/tailscale /usr/local/bin/tailscale; do
  [ -x "$t" ] && exec "$t" "$@"
done
echo "tailscale: not found" >&2
exit 127
`;
/** The wrappers in each agent's `bin/`, first on its jobs' PATH. */
const WRAPPERS: [string, string][] = [
  // A held simulator or iPhone puts its own wrapper ahead of this one. Never fall through to a Mac-wide install.
  ["agent-device", '#!/bin/sh\necho "You hold no device on this Mac. Run mac sim start first." >&2\nexit 69\n'],
  ["xcodebuild", XCODEBUILD],
  ["xcrun", XCRUN],
  ["tailscale", TAILSCALE],
];

const refuse = (message: string, fix?: string) => new ToolError("invalid", message, fix);
const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
/** The steps that write to the Mac's disk: each makes room first (`room`). */
const WRITES = new Set(["put", "checkout", "run", "sim_start"]);
const failed = (what: string, e: unknown) => new ToolError("failed", `${what}: ${e instanceof Error ? e.message : String(e)}`);

/** Plain summary of the commands allowed to run via `mac run` even when disk space is below FLOOR. */
export const CLEANUP_HINT =
  "each on its own, with nothing chained to it: df, du, xcrun simctl list, or rm -rf on anything in your own folder there, by its full path with no quotes, variables or patterns; and while no Mac job runs, xcrun simctl delete unavailable, pnpm store prune, npm cache clean, pod cache clean, bun pm cache rm, yarn cache clean, brew cleanup, or rm -rf on DerivedData/cache paths";

/** Splits one simple shell command into words, rejecting command chaining, pipes, redirections and subshells. */
function splitSimpleCommand(line: string): string[] | undefined {
  // Strip harmless standalone stderr silencing (`2>/dev/null`) so inspection commands like `du -sh ... 2>/dev/null` pass.
  const cleaned = line.replace(/(^|\s)2>\s*\/dev\/null(?=\s|$)/g, " ").trim();
  if (!cleaned) return undefined;
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "`" || (ch === "$" && cleaned[i + 1] === "(")) {
        return undefined;
      } else if (ch === "\\" && i + 1 < cleaned.length) {
        cur += cleaned[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "`" ||
      ch === ">" ||
      ch === "<" ||
      ch === "(" ||
      ch === ")" ||
      ch === "\n" ||
      ch === "\r"
    ) {
      return undefined;
    }
    if (ch === "$" && cleaned[i + 1] === "(") return undefined;
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(cur);
        cur = "";
        inWord = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < cleaned.length) {
      cur += cleaned[++i]!;
      inWord = true;
      continue;
    }
    cur += ch;
    inWord = true;
  }
  if (quote !== undefined) return undefined;
  if (inWord) words.push(cur);
  return words.length > 0 ? words : undefined;
}

function inspection(words: string[] | undefined): boolean {
  if (!words) return false;
  const [cmd, tool, action, set, subcommand] = words;
  return cmd === "df" || cmd === "du" || (cmd === "xcrun" && tool === "simctl" &&
    (action === "list" || (action === "--set" && !!set && !set.startsWith("-") && subcommand === "list")));
}

/** Known home-relative prefixes an agent may target with `rm` below FLOOR. */
const SAFE_RM_PREFIXES = [
  "Library/Developer/Xcode/DerivedData",
  "Library/Developer/CoreSimulator/Caches",
  SIMULATOR_LOGS,
  ...REBUILDABLE_CACHES.map((c) => c.rel),
  ".npm",
  "work/.cache",
  "work.noindex/.cache",
];

/** Whether `raw` is strictly a safely rebuildable cache or agent DerivedData path that `rm` may target below FLOOR. */
export function isSafeCleanupPath(raw: string, cacheHome?: string): boolean {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return false;
  // Never allow path traversal anywhere in the argument.
  if (trimmed.split("/").includes("..")) return false;
  // Agent-scoped fleetd env vars (always rebuildable DerivedData or shared cache).
  const envMatch = /^(\$\{?FLEETD_MAC_DERIVED_DATA\}?|\$\{?FLEETD_MAC_CACHE\}?|\$\{?FLEETD_MAC_DIR\}?\/DerivedData)(\/.*)?$/.exec(trimmed);
  if (envMatch) {
    const suffix = envMatch[2] ?? "";
    return !/[${}]/.test(suffix);
  }
  let rel: string | undefined;
  if (trimmed.startsWith("~/")) rel = trimmed.slice(2);
  else if (trimmed.startsWith("$HOME/")) rel = trimmed.slice(6);
  else if (trimmed.startsWith("${HOME}/")) rel = trimmed.slice(8);
  else if (cacheHome && trimmed.startsWith(`${cacheHome.replace(/\/+$/, "")}/`)) {
    rel = trimmed.slice(cacheHome.replace(/\/+$/, "").length + 1);
  }
  if (!rel || /[${}]/.test(rel)) return false;
  // Strip a trailing glob like `/*` after verifying the parent prefix.
  const withoutTrailingGlob = rel.replace(/\/\*+$/, "");
  if (!withoutTrailingGlob) return false;
  for (const prefix of SAFE_RM_PREFIXES) {
    if (withoutTrailingGlob === prefix || withoutTrailingGlob.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/**
 * Short allowlist of disk inspection and rebuildable-cache cleanup commands that still run via `mac run` when the
 * Mac's disk is below FLOOR, so agents can inspect and free space instead of deadlocking.
 */
export function isCleanupCommand(args: string[], cacheHome?: string): boolean {
  const words = splitSimpleCommand(args.join(" "));
  if (!words || words.length === 0) return false;
  const [cmd, a1, a2, a3] = words;
  if (inspection(words)) return true;
  if (cmd === "xcrun" && a1 === "simctl") {
    if (a2 === "delete" && a3 === "unavailable" && words.length === 4) return true;
    return false;
  }
  if (cmd === "pnpm" && a1 === "store" && a2 === "prune" && words.length === 3) return true;
  if (cmd === "npm" && a1 === "cache" && a2 === "clean") {
    return words.slice(3).every((w) => w === "--force" || w === "-f");
  }
  if (cmd === "pod" && a1 === "cache" && a2 === "clean") {
    return words.slice(3).every((w) => !w.startsWith("-") || w === "--all");
  }
  if (cmd === "bun" && a1 === "pm" && a2 === "cache" && a3 === "rm" && words.length === 4) return true;
  if (cmd === "yarn" && a1 === "cache" && a2 === "clean" && words.length === 3) return true;
  if (cmd === "brew" && a1 === "cleanup") {
    return words.slice(2).every((w) => !w.startsWith("-") || w === "-s" || w === "--scrub" || /^--prune=/.test(w));
  }
  if (cmd === "rm") {
    const paths: string[] = [];
    let endOfFlags = false;
    for (const w of words.slice(1)) {
      if (!endOfFlags && w === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && w.startsWith("-")) {
        if (!/^-[rRfv]+$/.test(w)) return false;
        continue;
      }
      paths.push(w);
    }
    return paths.length > 0 && paths.every((p) => isSafeCleanupPath(p, cacheHome));
  }
  return false;
}

/** What a plain `rm` names, for the job's relay to delete without a shell (job.ts `remove`). Nothing for a line a shell
 * could read as anything else (quotes, variables, patterns, `..`): only `~/` and `$HOME/` are known, as the job's home. */
export function plainRm(step: { args: string[]; env?: MacEnv[] }): Rm | undefined {
  const [cmd, ...words] = step.args.join(" ").trim().split(/ +/);
  const flags = words.splice(0, words.findIndex((w) => !/^-[rRfv]+$/.test(w))).join("");
  const plain = (w: string) => /^(~\/|\$HOME\/|\.?\/)?[\w.@][\w.@%+,:=/-]*$/.test(w) && !/(^|\/)\.\.?(\/|$)/.test(w.replace(/^\.\/+(?=[^/])/, ""));
  if (cmd !== "rm" || step.env?.length || words.length === 0 || !words.every(plain)) return undefined;
  return { paths: words, recursive: /r/i.test(flags), force: flags.includes("f") };
}

/** Runs `argv` with a timeout, killing it if it hangs. */
async function runTimed(argv: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code: child.signalCode ? null : code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** Deletes simulators whose runtime is no longer installed (`xcrun simctl delete unavailable`). Returns true only when
 * unavailable simulators were actually present and deleted; never touches available simulators or runtimes in use. */
export async function pruneUnavailableSims(xcrun = "xcrun"): Promise<boolean> {
  const listed = await runTimed([xcrun, "simctl", "list", "devices", "unavailable", "-j"], 60_000).catch(() => undefined);
  if (!listed || listed.code !== 0) return false;
  let unavailable = 0;
  try {
    const parsed = JSON.parse(listed.stdout) as { devices?: Record<string, unknown[]> };
    for (const list of Object.values(parsed.devices ?? {})) {
      if (Array.isArray(list)) unavailable += list.length;
    }
  } catch {
    return false;
  }
  if (unavailable === 0) return false;
  const deleted = await runTimed([xcrun, "simctl", "delete", "unavailable"], 60_000).catch(() => undefined);
  return deleted?.code === 0;
}

const TASK_ID = /^T[1-9][0-9]*$/;
/** A simulator that never booted holds a few megabytes: nothing to gain. */
const SIM_WORTH = 500e6;

/** Resets the default set's simulators shut down and unused for FOLDER_DAYS: each stays, as new, without what its boots
 * and apps left (3.4 GB in one on Dec 25). Never `keep`'s, nor one named for fleetd or a task. Whether any was reset. */
export async function eraseIdleSims(keep: Set<string>, now = Date.now(), xcrun = "xcrun"): Promise<boolean> {
  const listed = await runTimed([xcrun, "simctl", "list", "devices", "available", "-j"], 60_000);
  if (listed.code !== 0) return false;
  type Sim = { udid: string; name: string; state: string; dataPath: string; dataPathSize?: number };
  let erased = false;
  for (const sim of Object.values((JSON.parse(listed.stdout) as { devices: Record<string, Sim[]> }).devices).flat()) {
    if (sim.state !== "Shutdown" || (sim.dataPathSize ?? 0) < SIM_WORTH || keep.has(sim.udid) || /^fleetd-|(^|[^A-Za-z0-9])T[1-9][0-9]*($|[^A-Za-z0-9])/.test(sim.name)) continue;
    // Its last boot or shutdown is the last write to its record.
    const used = await stat(join(dirname(sim.dataPath), "device.plist")).then((s) => s.mtimeMs, () => now);
    if (used > now - FOLDER_DAYS * 86_400_000) continue;
    // simctl refuses one booted meanwhile.
    if ((await runTimed([xcrun, "simctl", "erase", sim.udid], 60_000)).code === 0) erased = true;
  }
  return erased;
}
const UDID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/** Whether `name` contains task id `task` (e.g. `T42`) as a standalone token, never matching `T42` inside `T420`. */
export function matchesTaskToken(name: string, task: string): boolean {
  if (!TASK_ID.test(task)) return false;
  return new RegExp(`(?:^|[^A-Za-z0-9])${task}(?:$|[^A-Za-z0-9])`).test(name);
}

/** A simulator recorded by a task's `xcrun` wrapper (`$FLEETD_MAC_DIR/.sims`). */
export type RecordedSim = { set: string; udid: string };

/** Reads `<dir>/.sims` recorded by `XCRUN` on `simctl create` / `clone`. */
export function readRecordedSims(dir: string): RecordedSim[] {
  let raw: string;
  try {
    raw = readFileSync(join(dir, ".sims"), "utf8");
  } catch {
    return [];
  }
  const out: RecordedSim[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tab = trimmed.indexOf("\t");
    const set = tab >= 0 ? trimmed.slice(0, tab).trim() : "";
    const udid = (tab >= 0 ? trimmed.slice(tab + 1) : trimmed).trim();
    if (UDID_RE.test(udid)) out.push({ set, udid });
  }
  return out;
}

/** Reads `<dir>/.derived-data` recorded by `XCODEBUILD` when a task passes a custom `-derivedDataPath`. */
export function readRecordedDerivedData(dir: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(join(dir, ".derived-data"), "utf8");
  } catch {
    return [];
  }
  return [...new Set(raw.split("\n").map((l) => l.trim()).filter(Boolean))];
}

/** Whether custom `-derivedDataPath` `p` is safe to delete when `task` ends (strictly inside `xcodeData` or the
 * task's own folder — never user files, Xcode Archives, or another task's folder). */
export function isSafeTaskDerivedData(p: string, taskDir: string, xcodeData?: string): boolean {
  if (!isAbsolute(p) || p.split("/").includes("..")) return false;
  const norm = p.replace(/\/+$/, "");
  if (!norm || norm === "/") return false;
  const under = (base: string) => {
    const b = base.replace(/\/+$/, "");
    return norm.startsWith(`${b}/`) && norm.length > b.length + 1;
  };
  if (under(taskDir)) return true;
  if (xcodeData && under(xcodeData)) return true;
  return false;
}

/**
 * Shuts down and deletes simulators created by ended tasks: every `{ set, udid }` recorded by the task's `xcrun`
 * wrapper, plus any simulator in CoreSimulator's default set whose device name carries an ended task's id token
 * (`matchesTaskToken`). Never touches any UDID in `protectedUdids` (simulators held by running tasks).
 */
export async function pruneTaskSimulators(
  tasks: string[],
  recorded: RecordedSim[],
  protectedUdids: Set<string>,
  xcrun = "xcrun",
): Promise<string[]> {
  const deleted: string[] = [];
  const seen = new Set<string>();
  const drop = async (set: string, udid: string) => {
    if (protectedUdids.has(udid) || seen.has(`${set}\t${udid}`)) return;
    seen.add(`${set}\t${udid}`);
    const prefix = set ? [xcrun, "simctl", "--set", set] : [xcrun, "simctl"];
    await runTimed([...prefix, "shutdown", udid], 30_000).catch(() => undefined);
    const out = await runTimed([...prefix, "delete", udid], 60_000).catch(() => undefined);
    if (out?.code === 0) deleted.push(udid);
  };
  for (const s of recorded) await drop(s.set, s.udid);
  const taskIds = tasks.filter((t) => TASK_ID.test(t));
  if (taskIds.length === 0) return deleted;
  const listed = await runTimed([xcrun, "simctl", "list", "devices", "-j"], 60_000).catch(() => undefined);
  if (!listed || listed.code !== 0) return deleted;
  try {
    const parsed = JSON.parse(listed.stdout) as { devices?: Record<string, { udid?: string; name?: string }[]> };
    for (const list of Object.values(parsed.devices ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const dev of list) {
        if (!dev?.udid || !dev?.name || !UDID_RE.test(dev.udid)) continue;
        if (taskIds.some((t) => matchesTaskToken(dev.name!, t))) await drop("", dev.udid);
      }
    }
  } catch {
    // Unreadable simctl JSON: leave default set alone.
  }
  return deleted;
}

/** An agent's folder on the Mac, by task (else by session), and the project it works on; on its own Mac, the
 * worktree its jobs run in (`repo`). */
export type Agent = { dir: string; project: string; name: string; repo?: string; machine?: string };
const repoOf = (a: Agent) => a.repo ?? join(a.dir, "repo");

/** `argv`, awaited off the event loop: a checkout of a whole tree never stalls the Mac's link or its other jobs. */
async function run(argv: string[], stdin?: Blob): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(argv, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function git(dir: string, args: string[]): Promise<string> {
  const out = await run(["git", "-C", dir, ...args]);
  if (out.code !== 0) throw new ToolError("failed", `git ${args[0]} failed on the Mac: ${out.stderr.trim()}`);
  return out.stdout;
}

/** A job: its relay's pid (its group's id, job.ts), its log and its end file; `exit` once it ended. */
type Job = { cwd?: string; command: string; taskRefs?: string[]; cleanup?: boolean; background: boolean; startedMs: number; pid: number; log: string; end: string; exit: number | undefined; followed: number; signaled?: number };
/** What a job's `<n>.json` beside its log keeps for the next node (`adoptJobs`). */
type JobRecord = { cwd?: string; command: string; taskRefs?: string[]; cleanup?: boolean; background: boolean; startedMs: number; pid: number; project: string; waitsUntil?: number };

/** Whether a build in this job may still wait for its turn or for room (disk.ts `noteWaiting`). */
function mayWait(entry: Job): boolean {
  try {
    return ((JSON.parse(readFileSync(`${entry.log.slice(0, -4)}.json`, "utf8")) as JobRecord).waitsUntil ?? 0) > Date.now();
  } catch {
    return false;
  }
}

/**
 * A job's shell: zsh as a login shell where there is one, so the agent's tools are on the PATH. A login shell's
 * path_helper (/etc/zprofile) puts the system's folders first, so the job's own PATH (`jobEnv`, its `xcodebuild`
 * and agent-device first) goes back in front of it. The Tailscale app's command, named by its path, is a function
 * there that goes to the agent's `tailscale` wrapper (`TAILSCALE`): a path skips the PATH.
 */
export function shellLine(args: string[]): string[] {
  const line = args.join(" ");
  return existsSync("/bin/zsh")
    ? ["/bin/zsh", "-lc", `PATH="$FLEETD_MAC_PATH:$PATH"; function ${TAILSCALE_APP} { "$FLEETD_MAC_DIR/bin/tailscale" "$@"; }; ${line}`]
    : ["/bin/sh", "-c", line];
}

/** The home an agent's jobs run with: in its folder, and gone with it. */
export const jobHome = (agent: Agent) => join(agent.dir, "home");

/** A job's environment: KEPT from the node's, the agent's folders and home, and the variables it named. */
export function jobEnv(
  agent: Agent,
  cache: string,
  named: MacEnv[],
  node: Record<string, string | undefined>,
  /** The agent's simulator's variables, while it holds one (sims.ts `env`), given the job's PATH. */
  sim?: (path: string) => [string, string][] | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of KEPT) if (node[k] !== undefined && k !== "PATH") env[k] = node[k]!;
  const path = node.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  // Homebrew's commands last, CocoaPods' among them: a launchd service's PATH has none.
  const brew = HOMEBREW_BINS.filter((b) => !path.split(":").includes(b)).map((b) => `:${b}`).join("");
  // CocoaPods refuses to run outside UTF-8, and a launchd service gets no LANG.
  env.LANG ??= "en_US.UTF-8";
  Object.assign(env, {
    PATH: `${join(agent.dir, "bin")}:${path}${brew}`,
    TMPDIR: join(agent.dir, "tmp"),
    // A home of the agent's own, not the Mac's person's (../agent_home.ts): what a program keeps under ~ is the agent's.
    ...homeVars(jobHome(agent), "darwin"),
    FLEETD_MAC_DIR: agent.dir,
    FLEETD_MAC_REPO: repoOf(agent),
    FLEETD_MAC_DERIVED_DATA: join(agent.dir, "DerivedData"),
    FLEETD_MAC_CACHE: cache,
    // Manners, not a fence: the Mac's node takes no calls from its jobs.
    FLEETD_NODE_SOCK: "/dev/null",
  });
  // The agent's simulator: agent-device's wrapper first on the PATH, pointed at it, and for plain simctl its udid and set.
  for (const [k, v] of sim?.(env.PATH!) ?? []) env[k] = v;
  // What the login shell puts back in front of its own (`shellLine`).
  env.FLEETD_MAC_PATH = env.PATH!;
  for (const { name, value } of named) env[name] = value;
  return env;
}

export class Host {
  /** Nonces seen within twice the skew. */
  private readonly seen = new Map<string, number>();
  private readonly jobs = new Map<string, { project: string; next: number; jobs: Map<number, Job> }>();
  /** The Mac's iOS simulators, where it has them (node/device/ios). */
  sims: MacSims | undefined;
  /** The real iPhone plugged into the Mac, lent to one agent at a time once its machine page's switch is on. */
  phone: MacPhone | undefined;
  /** On a Mac that runs agents: its machine's id, whose agents' steps name their worktree. */
  own: string | undefined;
  /** How many simulators at once the machine's screens settings say, as the hub's last `mac_call` carried it. */
  simCap: number | undefined;
  /** Xcode's own DerivedData (`~/Library/Developer/Xcode/DerivedData`), for the builds that went past an agent's. */
  xcodeData: string | undefined;
  /** The agents' Mac's home directory, under which REBUILDABLE_CACHES live (only set on the agents' Mac). */
  cacheHome: string | undefined;
  /** The programs running on the Mac (leftovers.ts); only set on the agents' Mac. */
  programs: (() => Promise<Program[]>) | undefined;
  /** Programs an ended agent may have left that stay, as they may be someone else's or are in use, each logged once. */
  private readonly leftAlone = new Set<string>();
  /** Since when a sweep finds something connected to each ended agent's programs, as their files say (`usedSince`). */
  private readonly usedFrom = new Map<string, number>();
  /** When macOS last refused to remove each ended agent's folder, as the file in it says (`refusedAt`). */
  private readonly refused = new Map<string, number>();
  inspectGradle = inspectMac;
  listOpenFiles = () => inspectMac(["/usr/sbin/lsof", "-nP", "-Fn0"]);
  /** Where a sweep that leaves the disk short of BUILD_ROOM notes what holds it (disk.ts `holdersPath`). */
  holdersFile: string | undefined;
  /** Other folders of fleetd's on the Mac's disk the note names, with their labels (fleetd's own simulators). */
  extraHolders: [string, string][] | undefined;
  /** The least a holder holds to be named. */
  holderMin = 100e6;
  foregroundIdle = FOREGROUND_IDLE;
  /** Removes unavailable simulators (`xcrun simctl delete unavailable`); only set on the agents' Mac. */
  pruneUnavailableSims: (() => Promise<boolean>) | undefined;
  /** Resets simulators unused for days but those it is given (`eraseIdleSims`); only set on the agents' Mac. */
  eraseIdleSims: ((keep: Set<string>) => Promise<boolean>) | undefined;
  /** Clang's shared module cache, outside the home; only set on the agents' Mac. */
  moduleCache: string | undefined;
  /** Asks macOS to free `bytes` of its search index (spotlight.ts), and says how many it did; only set on the agents' Mac. */
  purgeIndex: ((bytes: number) => Promise<number>) | undefined;
  /** The ask under way, and when the next may come. */
  purging: Promise<void> | undefined;
  private purgeAfter = 0;
  /** Removes simulators created by ended tasks (recorded `.sims` + per-task named devices). */
  pruneTaskSims: ((tasks: string[], recorded: RecordedSim[], protectedUdids: Set<string>) => Promise<string[]>) | undefined;
  /** Ended task ids whose name-based DerivedData/simulator prune already ran when no folder remained. */
  private readonly prunedEnded = new Set<string>();
  private readonly ready = new Set<string>();
  private readonly removing = new Map<string, PromiseWithResolvers<void>>();
  /** The free bytes on the disk that holds `path`. */
  freeBytes = freeBytes;
  /** Where a job's log stops growing (LOG_MAX; tests set less). */
  logMax = LOG_MAX;
  /** The command that holds a job (job.ts): this binary's `mac-job`, or job.ts itself from source. */
  relay: string[] = Bun.main.startsWith("/$bunfs/") ? [process.execPath, "mac-job"] : [process.execPath, join(import.meta.dir, "job.ts")];
  /** The Mac's build slots (macBuilds): the command a build waits in (heavy_slots.ts), and the jobs each runs. */
  builds: { slot: string; jobs: number } | undefined;
  /** Whether the Mac's link to the hub is up: while it's down no agent can follow its job, so none counts as left. */
  linked: () => boolean = () => true;
  /** The node stopped: what watches its jobs lets go, and the jobs run on for the next one. */
  private stopped = false;
  /** The upkeep under way, which every caller shares (`housekeep`). */
  private keeping: Promise<{ gone: string[]; freedBytes: number }> | undefined;
  /** The steps being answered, by their agent's folder: it is in use before the step touches it, while `room` sweeps. */
  private readonly arrived = new Set<{ name: string | undefined }>();
  private readonly cacheTurns = new Map<string, Promise<unknown>>();
  private readonly desktops = new Set<string>();

  constructor(
    /** `~/work.noindex` (`workRoot`): each agent's folder, and `.mirrors/` of each project's snapshots. */
    readonly root: string,
    /** This node's box key: what the agents' nodes seal their steps to. */
    private readonly key: { open(sealed: Uint8Array): Uint8Array | null },
    private readonly clock: () => number = Date.now,
  ) {}

  /** How many simulators the Mac runs at once, as its screens settings say now (null: its own default). */
  setSims(n: number | null): void {
    this.simCap = n ?? undefined;
    if (this.sims) this.sims.cap = this.simCap;
  }

  /** What the Mac is called in what agents read. */
  private called(): string {
    return this.own === undefined ? "The agents' Mac" : "This Mac";
  }

  private cache(): string {
    return join(this.root, ".cache");
  }

  /** One `mac_call`: its step opened, run, and its answer sealed back. */
  async answer(frame: MacCallFrame): Promise<MacResultFrame> {
    const refused = (error: McpToolError): MacResultFrame => ({ id: frame.id, error });
    let envelope: Envelope;
    let raw: Uint8Array;
    try {
      [envelope, raw] = this.open(frame.caller, frame.sealed);
    } catch (e) {
      return refused(e instanceof ToolError ? e.toJSON() : { code: "invalid", message: String(e) });
    }
    const answerKey = Buffer.from(envelope.answerKey ?? "", "base64");
    if (answerKey.length !== 32) return refused({ code: "invalid", message: "the step's answer key is not 32 bytes" });
    let answer: Answer;
    let out: Uint8Array = new Uint8Array();
    const arrived = { name: safePart(frame.caller.taskId ?? frame.caller.threadId) };
    this.arrived.add(arrived);
    try {
      // Room first: on a full disk even the agent's folder can't be made.
      const { step } = envelope;
      // Under the floor a plain `rm` needs no room, and is never a shell's from here on: its relay deletes only what is
      // in the agent's own folder. The shared caches' stays a cleanup job.
      const own = step.step === "run" && this.free() < FLOOR && !isCleanupCommand(step.args, this.cacheHome) ? plainRm(step) : undefined;
      if (step.step === "sim_start" && step.id && !step.again && arrived.name) this.sims?.begin(arrived.name, step.id);
      // A simulator start that waits does so in its line, which makes room for the first in it (sims.ts).
      const waits = step.step === "sim_start" && step.wait === true;
      if (WRITES.has(step.step) && !own && !waits) await this.room(step);
      // On a full disk it gets in line, or out of it, without its folder: that is made once there is room, by its next step.
      const lines = waits || step.step === "sim_end";
      const agent = this.agent(frame.caller, this.worktree(frame.caller, envelope.worktree), !lines || this.free() >= FLOOR);
      if (frame.sims !== undefined) this.setSims(frame.sims);
      if (frame.phone !== undefined) this.phone?.setOn(frame.phone);
      // Any step of the agent's keeps its simulator, and its lend of the phone.
      this.sims?.touch(agent.name);
      this.phone?.touch(agent.name);
      const [done, after] = await this.step(agent, step, raw, frame.screen, own);
      answer = { done };
      out = after;
    } catch (e) {
      answer = { error: e instanceof ToolError ? e.toJSON() : { code: "failed", message: (e as Error).message } };
    } finally {
      this.arrived.delete(arrived);
    }
    return { id: frame.id, sealed: sealAnswer(answerKey, answer, out) };
  }

  /** The step inside and the raw bytes after it, if it was sealed to this Mac for the session the hub names, lately, and never before. */
  open(caller: MacCaller, sealed: string): [Envelope, Uint8Array] {
    const plain = this.key.open(Buffer.from(sealed, "base64"));
    if (!plain) throw refuse("the step was not sealed to this Mac's key");
    let envelope: Envelope;
    let raw: Uint8Array;
    try {
      [envelope, raw] = splitRaw<Envelope>(plain);
    } catch (e) {
      throw refuse(`the step doesn't read: ${(e as Error).message}`);
    }
    if (envelope.thread !== caller.threadId) throw refuse("the step was sealed for another agent's session");
    const now = this.clock();
    if (Math.abs(now - envelope.atMs) > SKEW_MS) {
      throw refuse("the step's clock is more than 5 minutes from the Mac's", "check both machines' clocks, then run the command again");
    }
    for (const [n, at] of this.seen) if (now - at > 2 * SKEW_MS) this.seen.delete(n);
    if (this.seen.has(envelope.nonce)) throw refuse("the step came a second time");
    this.seen.set(envelope.nonce, now);
    return [envelope, raw];
  }

  /** The worktree a step of the Mac's own agents names: an existing folder, from this machine only. */
  private worktree(caller: MacCaller, named: string | undefined): string | undefined {
    if (named === undefined || this.own === undefined || caller.machineId !== this.own) return undefined;
    if (!isAbsolute(named) || !existsSync(named) || !statSync(named).isDirectory()) throw refuse(`${named} is no worktree on this Mac`);
    return named;
  }

  /** The caller's folder, made with its `bin/` the first time (unless not to `make` it): by task, else by session. */
  agent(caller: MacCaller, repo?: string, make = true): Agent {
    const named = caller.taskId ?? caller.threadId;
    const name = safePart(named);
    if (!name) throw refuse(`${named} can't name a folder`);
    if (this.removing.has(name)) throw refuse("The Mac is removing this task's previous folder", "try again once cleanup finishes");
    const project = safePart(caller.projectId);
    if (!project) throw refuse("the bot's id can't name a folder");
    const dir = join(this.root, name);
    const agent = { dir, project, name, machine: caller.machineId, ...(repo === undefined ? {} : { repo }) };
    if (!make) {
      // Waiting, it still uses the folder it has: a sweep for room leaves its build.
      const now = new Date();
      if (existsSync(join(dir, ".used"))) utimesSync(join(dir, ".used"), now, now);
      return agent;
    }
    try {
      for (const sub of ["jobs", "in", "out", "tmp", "bin", "DerivedData"]) mkdirSync(join(dir, sub), { recursive: true });
      // A folder from an older node gets this one's wrappers: its jobs went past them.
      for (const [name, script] of WRAPPERS) {
        const shim = join(dir, "bin", name);
        if (!existsSync(shim) || readFileSync(shim, "utf8") !== script) writeFileSync(shim, script, { mode: 0o755 });
      }
      // Touched by every step: what the sweep goes by.
      writeFileSync(join(dir, ".used"), "");
      this.prunedEnded.delete(name);
      rmSync(this.usedSince(name), { force: true });
      this.usedFrom.delete(name);
      rmSync(join(dir, REFUSED), { force: true });
      this.refused.delete(name);
    } catch (e) {
      throw failed("the agent's folder on the Mac was not made", e);
    }
    return agent;
  }

  private mirror(project: string): string {
    return join(this.root, ".mirrors", `${project}.git`);
  }

  /**
   * The step, with the raw bytes after it (a `put`'s piece); the answer, with those that go after it (a raw `get`'s).
   * `screen`: the screen the hub made for a `sim_start`, which the simulator it lends shows as.
   */
  async step(agent: Agent, step: Step, raw: Uint8Array = new Uint8Array(), screen?: SimScreen, own?: Rm): Promise<[Done, Uint8Array]> {
    const none = new Uint8Array();
    switch (step.step) {
      case "have":
        return [{ step: "have", snapshots: await haves(this.mirror(agent.project), agent.name), raw: true }, none];
      case "put": {
        const name = safePart(step.name);
        if (!name) throw refuse(`${step.name} can't name a file`);
        const data = step.dataB64 === "" ? raw : Buffer.from(step.dataB64, "base64");
        return [put(join(agent.dir, "in", name), step.offset, data), none];
      }
      case "checkout": {
        let pack: string | undefined;
        if (step.pack != null) {
          const name = safePart(step.pack);
          if (!name) throw refuse(`${step.pack} can't name a file`);
          pack = join(agent.dir, "in", name);
        }
        const done = await checkout(this.mirror(agent.project), repoOf(agent), agent.name, step.snapshot, pack);
        rmSync(join(agent.dir, FREED), { force: true });
        return [done, none];
      }
      case "run":
        // The job's home, with the person's developer tools' folders linked into it (../agent_home.ts).
        await prepareAgentHome(jobHome(agent), homeDir()).catch((e) => {
          throw failed("the job's home was not made on the Mac", e);
        });
        return [await inTurn(this.cacheTurns, "shared", async () => this.start(agent, step.args, step.env ?? [], step.background, own)), none];
      case "logs":
        return [await this.logs(agent.name, step.job, step.offset), none];
      case "ps":
        return [{ step: "ps", jobs: this.list(agent.name) }, none];
      case "kill":
        return [{ step: "kill", job: step.job, killed: this.kill(agent.name, step.job) }, none];
      case "get":
        return await get(agent.dir, repoOf(agent), step.path, step.offset, step.raw ?? false, agent.repo !== undefined);
      case "sim_start":
        if (!this.sims) {
          throw new ToolError(
            "failed",
            `${this.called()} has no iOS simulators: its golden simulator isn't made.`,
            `do without a simulator and say so; an admin finishes the Mac's setup in ${settingsPath()} › Machines`,
          );
        }
        return [
          await this.sims.start(agent, step.device, step.wait ?? false, screen, {
            ...(step.id ? { id: step.id } : {}),
            ...(step.again ? { again: true } : {}),
            ...(step.person === undefined ? {} : { person: step.person }),
            ...(step.runtime === undefined ? {} : { runtime: step.runtime }),
          }),
          none,
        ];
      case "sim_control": {
        if (!this.sims) throw new ToolError("invalid", "You hold no simulator on the Mac.", "mac sim start first");
        const { shot, device } = await this.sims.control(agent.name, step.control, step.value);
        if (!shot) return [{ step: "sim_control", device }, none];
        const path = join(agent.dir, "out", `sim-${new Date(this.clock()).toISOString().replace(/[:.]/g, "-")}.png`);
        writeFileSync(path, shot.png);
        return [{ step: "sim_control", device, path, width: shot.width, height: shot.height }, none];
      }
      case "sim_end":
        return [{ step: "sim_end", ended: this.sims?.end(agent.name) ?? false, ...(this.phone?.holder?.agent === agent.name ? { phone: true } : {}) }, none];
      case "phone_start":
        if (!this.phone) {
          throw new ToolError(
            "failed",
            `${this.called()} can't lend a real iPhone: only a Mac lends one.`,
            "do without a real iPhone and say so",
          );
        }
        this.phone.called = this.called();
        return [await this.phone.start({ name: agent.name, project: agent.project, ...(agent.machine ? { machine: agent.machine } : {}) }, step.app, step.wait ?? false, screen), none];
      case "phone_end":
        return [{ step: "phone_end", ended: this.phone?.end(agent.name, "the agent ended its lend") ?? false, ...(this.sims?.held.has(agent.name) ? { sim: true } : {}) }, none];
      default:
        throw refuse(`the Mac doesn't know the step ${(step as { step: string }).step}`);
    }
  }

  // ---- jobs (jobs.rs) ----

  private checkCleanup(args: string[]): boolean {
    if (inspection(splitSimpleCommand(args.join(" ")))) return false;
    const cleanup = isCleanupCommand(args, this.cacheHome);
    for (const { jobs } of this.jobs.values()) {
      for (const job of jobs.values()) {
        if (job.exit !== undefined) continue;
        if (cleanup) throw refuse("Cache cleanup must wait for running Mac jobs to finish");
        if (job.cleanup) throw refuse("A Mac cache cleanup job is running", "try again once it finishes");
      }
    }
    return cleanup;
  }

  private start(agent: Agent, args: string[], named: MacEnv[], background: boolean, own?: Rm): Done {
    if (args.every((a) => a.trim() === "")) throw refuse("mac run needs a command", "mac run -- <command line>");
    const cleanup = !own && this.checkCleanup(args);
    let mine = this.jobs.get(agent.name);
    if (!mine) this.jobs.set(agent.name, (mine = { project: agent.project, next: 0, jobs: new Map() }));
    const running = [...mine.jobs.values()].filter((j) => j.exit === undefined).length;
    if (running >= RUNNING_MAX) {
      throw refuse(`you have ${running} jobs running on the Mac, the most at once`, "end some with mac kill (mac ps lists them)");
    }
    if (!own && !isCleanupCommand(args, this.cacheHome) && !existsSync(repoOf(agent)) && existsSync(join(agent.dir, FREED))) {
      throw refuse("Your pushed work on the Mac was freed for room after an hour unused.", "run mac push, then this command again");
    }
    mkdirSync(this.cache(), { recursive: true });
    // The oldest finished jobs' logs go, so an agent's many jobs don't pile up on the disk.
    const finished = [...mine.jobs].filter(([, j]) => j.exit !== undefined);
    for (const [n, j] of finished.slice(0, Math.max(finished.length - JOBS_KEPT + 1, 0))) {
      for (const f of [j.log, j.end, join(dirname(j.log), `${n}.json`)]) rmSync(f, { force: true });
      mine.jobs.delete(n);
    }
    const job = ++mine.next;
    const log = join(agent.dir, "jobs", `${job}.log`);
    const end = join(agent.dir, "jobs", `${job}.end`);
    try {
      writeFileSync(log, this.outputNote(agent.dir));
      rmSync(end, { force: true });
    } catch (e) {
      throw failed("the job's log was not made on the Mac", e);
    }
    const cwd = existsSync(repoOf(agent)) ? repoOf(agent) : agent.dir;
    const at = (p: string) => resolve(cwd, p.replace(/^(~|\$HOME)(?=\/)/, () => jobHome(agent))) + (p.endsWith("/") ? "/" : "");
    const spec: JobSpec = {
      ...(own ? { argv: [], remove: { ...own, root: agent.dir, paths: own.paths.map(at) } } : { argv: shellLine(args) }),
      cwd,
      named,
      logMax: this.logMax,
    };
    let child: Subprocess<"pipe", "ignore", "ignore">;
    const storage = storageAt(cwd);
    const line = args.join(" ");
    const inputs = [line];
    for (const { value } of named) {
      inputs.push(value);
      try {
        inputs.push(realpathSync(isAbsolute(value) ? value : `${cwd}/${value}`));
      } catch {}
    }
    const taskRefs = [...new Set(inputs.flatMap((input) => input.toUpperCase().match(/(?<![A-Z0-9])T[1-9][0-9]*(?![A-Z0-9])/g) ?? []))];
    const command = masker(named)(line);
    const startedMs = this.clock();
    storage?.leaseCheckout(cwd, `mac:${log}`);
    try {
      // Its own session, so it outlives the node and `kill` ends its whole group; the values to mask go on stdin.
      child = Bun.spawn([...this.relay, log, end], {
        cwd,
        env: {
          ...(this.builds ? { FLEETD_MAC_BUILD_SLOT: this.builds.slot, FLEETD_MAC_BUILD_JOBS: String(this.builds.jobs) } : {}),
          [JOB_ENV]: join(agent.dir, "jobs", `${job}.json`),
          ...jobEnv(agent, this.cache(), named, process.env, (path) => this.phone?.env(agent.name, path) ?? this.sims?.env(agent.name, path)),
        },
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      });
      try {
        const record: JobRecord = { cwd, command, taskRefs, cleanup, background, startedMs, pid: child.pid, project: agent.project };
        writeFileSync(join(agent.dir, "jobs", `${job}.json`), JSON.stringify(record));
        child.stdin.write(JSON.stringify(spec));
      } finally {
        void child.stdin.end();
      }
      child.unref();
    } catch (e) {
      storage?.release(`mac:${log}`);
      throw failed("the command didn't start on the Mac", e);
    }
    const entry: Job = { cwd, command, taskRefs, cleanup, background, startedMs, pid: child.pid, log, end, exit: undefined, followed: Date.now() };
    mine.jobs.set(job, entry);
    void child.exited.then(() => this.finish(agent.name, entry));
    if (!background) void this.endUnfollowed(agent.name, job);
    return { step: "run", job };
  }

  /** The job's end as its relay wrote it; none written, it was killed (`signaled`) or its relay died. */
  private finish(agent: string, entry: Job): void {
    if (entry.exit !== undefined) return;
    let code: number | undefined;
    try {
      const text = readFileSync(entry.end, "utf8").trim();
      if (/^[0-9]+$/.test(text)) code = Number(text);
    } catch {}
    entry.exit = code ?? (entry.signaled !== undefined ? 128 + entry.signaled : 1);
    storageAt(entry.cwd ?? this.root)?.release(`mac:${entry.log}`);
    // A job that drove the agent's simulator is a line in its screen's log.
    this.sims?.ran(agent, entry.command, entry.exit === 0, this.clock() - entry.startedMs);
  }

  /** A job a node before started: its end, looked for every second until its relay is gone. */
  private async watch(agent: string, entry: Job): Promise<void> {
    while (!this.stopped && entry.exit === undefined && alive(entry.pid)) await Bun.sleep(1000);
    if (!this.stopped) this.finish(agent, entry);
  }

  /** A foreground job its agent stopped following ends. While the Mac's link is down no one can follow it, and while a
   * build in it may wait its agent's command may have ended: that time doesn't count. */
  private async endUnfollowed(agent: string, job: number): Promise<void> {
    for (;;) {
      const j = this.jobs.get(agent)?.jobs.get(job);
      if (this.stopped || !j || j.exit !== undefined) return;
      if (!this.linked() || mayWait(j)) j.followed = Date.now();
      const left = this.foregroundIdle - (Date.now() - j.followed);
      if (left <= 0) {
        this.kill(agent, job);
        return;
      }
      await Bun.sleep(Math.min(left, 1000));
    }
  }

  /** Output from `offset`, waiting up to LOGS_WAIT for some while the job runs. */
  private async logs(agent: string, job: number, offset: number): Promise<Done> {
    const j = this.jobs.get(agent)?.jobs.get(job);
    if (!j) throw new ToolError("not_found", `You have no job ${job} on the Mac.`, "mac ps lists your jobs");
    j.followed = Date.now();
    const deadline = Date.now() + LOGS_WAIT;
    for (;;) {
      const ended = j.exit;
      const size = existsSync(j.log) ? statSync(j.log).size : 0;
      if (size > offset || ended !== undefined || Date.now() >= deadline) {
        const data = readFrom(j.log, offset, LOGS_MAX);
        const next = offset + data.length;
        const done = ended !== undefined && next >= size;
        return { step: "logs", dataB64: Buffer.from(data).toString("base64"), offset: next, done, ...(done && ended !== undefined ? { exitCode: ended } : {}) };
      }
      await Bun.sleep(200);
    }
  }

  private list(agent: string): MacJob[] {
    return [...(this.jobs.get(agent)?.jobs.entries() ?? [])]
      .map(([job, j]) => ({
        job,
        command: j.command,
        background: j.background,
        running: j.exit === undefined,
        ...(j.exit === undefined ? {} : { exitCode: j.exit }),
        startedMs: j.startedMs,
      }))
      .sort((a, b) => a.job - b.job);
  }

  /** SIGTERM to the job's process group (its relay's), SIGKILL after KILL_GRACE; false when it wasn't running. */
  private kill(agent: string, job: number): boolean {
    const j = this.jobs.get(agent)?.jobs.get(job);
    if (!j || j.exit !== undefined) return false;
    const signal = (sig: NodeJS.Signals, n: number) => {
      j.signaled = n;
      try {
        process.kill(-j.pid, sig);
      } catch {}
    };
    signal("SIGTERM", 15);
    setTimeout(() => j.exit === undefined && signal("SIGKILL", 9), KILL_GRACE).unref();
    return true;
  }

  /** What agents do on the Mac now, for the menu bar: the simulators they hold and the jobs they run, oldest first. */
  activity(): Activity {
    const simulators: SimActivity[] = this.sims?.activity() ?? [];
    const jobs: JobActivity[] = [...this.jobs]
      .flatMap(([agent, mine]) =>
        [...mine.jobs]
          .filter(([, j]) => j.exit === undefined)
          .map(([job, j]) => ({ agent, projectId: mine.project, job, command: clipCommand(j.command), startedMs: j.startedMs })),
      )
      .sort((a, b) => a.startedMs - b.startedMs || (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0) || a.job - b.job);
    return { simulators, jobs };
  }

  /** The agents with a job running or a simulator held: their folders never go. */
  busy(): Set<string> {
    const { simulators, jobs } = this.activity();
    return new Set([...simulators.map((s) => s.agent), ...jobs.map((j) => j.agent)]);
  }

  /** The agents with a `mac run` job running right now (excludes agents that only hold a simulator). */
  busyJobs(): Set<string> {
    return new Set(this.activity().jobs.map((j) => j.agent));
  }

  /** UDIDs of simulators that belong to active/kept tasks (lent or recorded in their `.sims`) so pruning never touches them. */
  private protectedSimUdids(removing: Set<string>): Set<string> {
    const keep = new Set<string>();
    const held = (this.sims as { held?: Map<string, { lent?: { udid?: string } }> } | undefined)?.held;
    if (held) {
      for (const [agent, h] of held) {
        if (!removing.has(agent) && h.lent?.udid) keep.add(h.lent.udid);
      }
    }
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return keep;
    }
    for (const name of names) {
      if (name.startsWith(".") || removing.has(name)) continue;
      for (const s of readRecordedSims(join(this.root, name))) keep.add(s.udid);
    }
    return keep;
  }

  /** Recorded custom DerivedData paths still referenced by active/kept tasks so pruning never deletes a shared build in progress. */
  private protectedDerivedData(removing: Set<string>): Set<string> {
    const keep = new Set<string>();
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return keep;
    }
    for (const name of names) {
      if (name.startsWith(".") || removing.has(name)) continue;
      for (const dd of readRecordedDerivedData(join(this.root, name))) keep.add(dd.replace(/\/+$/, ""));
    }
    return keep;
  }

  /** The builds outside their folders that `tasks` answer for: those recorded by a custom `-derivedDataPath` and those
   * in `xcodeData` named after one. None that a kept task records or is named in too. */
  private async buildsOf(tasks: string[]): Promise<string[]> {
    const removing = new Set(tasks);
    const kept = this.protectedDerivedData(removing);
    const keptTasks = (existsSync(this.root) ? readdirSync(this.root) : []).filter((name) => TASK_ID.test(name) && !removing.has(name));
    const taskIds = tasks.filter((t) => TASK_ID.test(t));
    const recorded = tasks.flatMap((t) => {
      const dir = join(this.root, t);
      return readRecordedDerivedData(dir).filter((path) => !path.startsWith(`${dir}/`) && isSafeTaskDerivedData(path, dir, this.xcodeData));
    });
    const named = (this.xcodeData && taskIds.length ? await readdir(this.xcodeData).catch(() => []) : [])
      .filter((build) => taskIds.some((t) => matchesTaskToken(build, t)) && !keptTasks.some((k) => matchesTaskToken(build, k)))
      .map((build) => join(this.xcodeData!, build));
    return [...new Set([...recorded, ...named].map((path) => path.replace(/\/+$/, "")))].filter((path) => !kept.has(path) && existsSync(path));
  }

  /** Prunes per-task DerivedData (`buildsOf`; not while a job runs, which may use them) and simulators created by
   * `tasks` (recorded `.sims` + task-named devices), leaving every other task's alone. */
  private async pruneTasksArtifacts(tasks: string[], withFolders: string[]): Promise<void> {
    if (tasks.length === 0) return;
    const removing = new Set(tasks);
    if (this.busyJobs().size === 0) {
      for (const build of await this.buildsOf(tasks)) await rm(build, { recursive: true, force: true }).catch(() => undefined);
    }
    const recordedSims = withFolders.flatMap((t) => readRecordedSims(join(this.root, t)));
    const taskIds = tasks.filter((t) => TASK_ID.test(t));
    if (this.pruneTaskSims && (recordedSims.length > 0 || taskIds.length > 0)) {
      const keep = this.protectedSimUdids(removing);
      await this.pruneTaskSims(tasks, recordedSims, keep).catch(() => undefined);
    }
  }

  /** What a task's next job is told, once, after its build output was freed; else nothing. */
  private outputNote(dir: string): string {
    const marker = join(dir, OUTPUT_FREED);
    if (!existsSync(marker)) return "";
    const paths = readFileSync(marker, "utf8").trim().split("\n").join(", ");
    rmSync(marker, { force: true });
    return `fleetd: the Mac had no room for a build while you ran nothing here, so it freed output you can make again: ${paths}. Your files, results and logs are as they were; install or build again if this needs it.\n`;
  }

  /**
   * Still short of the `need` a build has, quiet tasks' build output goes (output.ts), longest unused first, until a
   * build fits: a task's folder stays until its order lets it end, often hours after its last build (Dec 22: tasks'
   * folders held 23 GB while builds were refused at 22.6 GB free). Never a task's with a step, job, simulator or
   * phone, one a running job names, one with a file open in it, or one a step used within ENDED_QUIET.
   */
  private async freeOutput(now: number, need: number): Promise<string[]> {
    if (!this.cacheHome || this.free() >= need || !existsSync(this.root)) return [];
    const tasks = readdirSync(this.root)
      .filter((name) => TASK_ID.test(name))
      .map((name) => ({ name, used: usedAt(join(this.root, name)) ?? now }))
      .sort((a, b) => a.used - b.used);
    const gone: string[] = [];
    for (const { name } of tasks) {
      if (this.free() >= Math.max(LOW_FREE, need)) break;
      const dir = join(this.root, name);
      const quiet = () => (usedAt(dir) ?? now) <= now - ENDED_QUIET && !this.inUse(name);
      try {
        if (!quiet() || [...this.protectedDerivedData(new Set([name]))].some((path) => path.startsWith(`${dir}/`))) continue;
        const paths = await outputOf(dir);
        if (!paths.length || !(await this.unusedDuringJobs(name, dir)) || !quiet()) continue;
        const marker = join(dir, OUTPUT_FREED);
        const freed = new Set(existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : []);
        for (const path of paths) {
          if (!quiet()) break;
          writeFileSync(marker, `${[...freed.add(path)].join("\n")}\n`);
          await clearOutput(dir, path, quiet);
        }
        gone.push(`${name}'s build output`);
      } catch (e) {
        console.warn(`${new Date().toISOString()} WARN the Mac kept ${name}'s build output {"error":${JSON.stringify(String(e))}}`);
      }
    }
    return gone;
  }

  private inUse(name: string): boolean {
    return this.removing.has(name) || this.running(name) || [...this.arrived].some((step) => step.name === name);
  }

  /** Whether agent `name` has a job running. */
  private running(name: string): boolean {
    return [...(this.jobs.get(name)?.jobs.values() ?? [])].some((job) => job.exit === undefined);
  }

  /** Ends an ended task's leftover jobs (a server it started and never stopped) and waits for them; false if one
   * outlives KILL_GRACE. */
  private async stopJobs(name: string): Promise<boolean> {
    const running = () => [...(this.jobs.get(name)?.jobs ?? [])].filter(([, j]) => j.exit === undefined).map(([job]) => job);
    const jobs = running();
    if (!jobs.length) return true;
    for (const job of jobs) this.kill(name, job);
    for (const end = Date.now() + KILL_GRACE + 3_000; running().length && Date.now() < end; ) await Bun.sleep(100);
    if (running().length) return false;
    console.info(`${new Date().toISOString()} INFO the Mac stopped ended task ${name}'s leftover jobs: ${jobs.join(", ")}`);
    return true;
  }

  /** After slow simulator and artifact pruning, return the quiet folders for the hub to recheck one at a time. */
  async prepareEnded(tasks: string[], now = Date.now(), ciBuilds: string[] = [], leftBehind = false): Promise<string[]> {
    this.ready.clear();
    await Promise.all([...this.removing.values()].map((removal) => removal.promise));
    const busy = this.busy();
    const names: string[] = [];
    const orphanTasks: string[] = [];
    for (const t of tasks) {
      if (!TASK_ID.test(t) || this.removing.has(t)) continue;
      // The phone is the Mac's only one: a task that ended lets it go at once, however lately it used it.
      this.phone?.end(t, "its task ended");
      if (!existsSync(join(this.root, t))) {
        if (!busy.has(t) && !this.prunedEnded.has(t)) orphanTasks.push(t);
        continue;
      }
      if (this.quiet(t, now)) names.push(t);
    }
    const allEnded = [...names, ...orphanTasks];
    if (allEnded.length > 0) {
      await inTurn(this.cacheTurns, "shared", () => this.pruneTasksArtifacts(allEnded, names));
      if (this.prunedEnded.size > 5000) this.prunedEnded.clear();
      // One without a folder comes up again only by its name: not done while its builds wait for others' jobs to end.
      const waiting = orphanTasks.length ? await this.buildsOf(orphanTasks) : [];
      for (const t of allEnded) if (!waiting.some((build) => matchesTaskToken(basename(build), t))) this.prunedEnded.add(t);
    }
    if (leftBehind) names.push(...(await this.leftBehind(new Set(tasks), now)).filter((name) => !names.includes(name)));
    for (const name of names) this.ready.add(name);
    if (ciBuilds.length && this.free() < LOW_FREE) {
      for (const name of ciBuilds) {
        if (!TASK_ID.test(name) || busy.has(name) || this.inUse(name)) continue;
        const dir = join(this.root, name);
        if ((usedAt(dir) ?? now) > now - ENDED_QUIET || !existsSync(join(dir, "DerivedData"))) continue;
        this.ready.add(`build:${name}`);
        names.push(name);
      }
    }
    return names;
  }

  /** Whether no step touched agent `name`'s folder lately. */
  private quiet(name: string, now: number): boolean {
    return (usedAt(join(this.root, name)) ?? now) <= now - (this.running(name) ? ENDED_JOBS_QUIET : ENDED_QUIET);
  }

  /** What else may be an ended task's: quiet folders of tasks the hub didn't name (it names those that ended lately),
   * and programs still running from a folder that is gone. The hub knows which of them ended. */
  private async leftBehind(named: Set<string>, now: number): Promise<string[]> {
    const folders = existsSync(this.root) ? readdirSync(this.root).filter((name) => !named.has(name) && this.quiet(name, now)) : [];
    const all = await this.runningPrograms();
    const root = this.realRoot();
    const programs = [...foldersOf(all, root)].filter((name) => {
      const { ours, unsure } = this.leftBy(all, root, name);
      return !existsSync(join(this.root, name)) && (ours.length > 0 || unsure.some((p) => !this.leftAlone.has(programKey(p))));
    });
    return [...new Set([...folders, ...programs])].filter((name) => TASK_ID.test(name) && !this.removing.has(name));
  }

  private leftBy(all: Program[], root: string, name: string) {
    const had = [...(this.jobs.get(name)?.jobs.values() ?? [])].filter((job) => job.exit !== undefined);
    // While a job ran, its group's number was its own: a program of that number started then is the job's.
    const ofJob = (p: Program) => {
      const at = Date.parse(p.started);
      return had.some((job) => job.pid === p.group && at + 1000 > job.startedMs && at <= (statSync(job.end, { throwIfNoEntry: false })?.mtimeMs ?? 0));
    };
    return leftBy(all, root, name, this.jobGroups((agent) => agent !== name), ofJob, this.jobGroups((agent) => agent === name));
  }

  private realRoot(): string {
    return existsSync(this.root) ? realpathSync(this.root) : this.root;
  }

  /** The file made when a sweep first found something connected to ended agent `name`'s programs: updates may restart
   * this node more than once in that hour. */
  private usedSince(name: string): string {
    return join(this.root, ".used-since", name);
  }

  /** Writes that file. A full disk may refuse it: the hour counts from `usedFrom` all the same, and the file follows at
   * a later sweep or as the node stops. */
  private noteUsed(name: string): void {
    const [since, from] = [this.usedSince(name), this.usedFrom.get(name)! / 1000];
    try {
      mkdirSync(dirname(since), { recursive: true });
      if (existsSync(since)) return;
      writeFileSync(since, "");
      utimesSync(since, from, from);
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN the Mac didn't note since when ended task ${name}'s programs are in use {"error":${JSON.stringify(String(e))}}`);
    }
  }

  private async runningPrograms(): Promise<Program[]> {
    return (await this.listPrograms()) ?? [];
  }

  /** The programs running now; undefined when they can't be listed. */
  private async listPrograms(): Promise<Program[] | undefined> {
    try {
      return this.programs ? await this.programs() : [];
    } catch (e) {
      console.warn(`${new Date().toISOString()} WARN the Mac's programs were not listed {"error":${JSON.stringify(String(e))}}`);
      return undefined;
    }
  }

  /** The process groups of the jobs `of` those agents run now (each its relay's pid). */
  private jobGroups(of: (agent: string) => boolean): Set<number> {
    return new Set([...this.jobs].filter(([agent]) => of(agent)).flatMap(([, { jobs }]) => [...jobs.values()].filter((j) => j.exit === undefined).map((j) => j.pid)));
  }

  /** Ends what ended task `name` left running: its jobs, and the programs detached from them or older than this node;
   * false if one wouldn't end. While something else is connected to one, all stay, for USED_GRACE at most: two ended
   * agents' would hold each other for ever. A program that may be someone else's stays, and is logged. */
  private async endLeftovers(name: string, now: number): Promise<boolean> {
    const all = await this.listPrograms();
    if (!all) return !this.running(name);
    const { ours, unsure } = this.leftBy(all, this.realRoot(), name);
    const said = (list: Program[]) => list.map((p) => `${p.pid} ${p.file ?? "?"} since ${p.started}`).join(", ");
    const stay = (list: Program[], why: string) => {
      const fresh = list.filter((p) => !this.leftAlone.has(programKey(p)));
      for (const p of fresh) this.leftAlone.add(programKey(p));
      if (fresh.length) console.info(`${new Date().toISOString()} INFO the Mac left programs of ended task ${name} alone, ${why}: ${said(fresh)}`);
    };
    stay(unsure, "as it isn't certain the task started them and nobody else uses them");
    const used = inUse(all, ours);
    const since = this.usedSince(name);
    if (used.length) {
      this.usedFrom.set(name, this.usedFrom.get(name) ?? statSync(since, { throwIfNoEntry: false })?.mtimeMs ?? now);
      this.noteUsed(name);
    }
    if (used.length && now - this.usedFrom.get(name)! < USED_GRACE) {
      stay(used, "for an hour at most, while another program is connected to them");
      return false;
    }
    const jobs = this.jobGroups((agent) => agent === name);
    if (!(await this.stopJobs(name))) return false;
    const left = ours.filter((p) => !jobs.has(p.group));
    const ended = await endPrograms(left, () => this.runningPrograms(), KILL_GRACE);
    if (ended) {
      rmSync(since, { force: true });
      this.usedFrom.delete(name);
    }
    if (!left.length) return ended;
    console.info(`${new Date().toISOString()} INFO the Mac ${ended ? "ended" : "couldn't end"} programs ended task ${name} left running: ${said(left)}`);
    return ended;
  }

  /** Whether no running job of another agent may be using agent `name`'s folder. */
  private noJobUses(name: string): boolean {
    return ![...this.jobs].some(([agent, { jobs }]) =>
      agent !== name && [...jobs.values()].some((job) => job.exit === undefined && (job.cleanup || !job.taskRefs || job.taskRefs.includes(name))),
    );
  }

  private async unusedDuringJobs(name: string, dir: string): Promise<boolean> {
    if (!this.cacheHome || this.desktops.size || this.sims?.held.has(name) || this.phone?.holder?.agent === name || !this.noJobUses(name)) return false;
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return false;
    const files = (await this.listOpenFiles())?.toLowerCase();
    if (!files?.includes("\0n/")) return false;
    const path = realpathSync(dir).toLowerCase();
    return !files.includes(`${path}/`) && !files.includes(`${path}\0`);
  }

  /** The hub confirmed this task is still ended. Check for local activity again immediately before removal. */
  async ended(name: string, now = Date.now(), buildOnly = false): Promise<string[]> {
    if (!TASK_ID.test(name) || !this.ready.delete(buildOnly ? `build:${name}` : name) || (buildOnly ? this.inUse(name) : this.removing.has(name))) return [];
    const removal = Promise.withResolvers<void>();
    this.removing.set(name, removal);
    try {
      const removed = await inTurn(this.cacheTurns, "shared", async () => {
        const dir = join(this.root, name);
        const there = existsSync(dir);
        if (there && !this.quiet(name, now)) return false;
        // The hub just confirmed the task ended: jobs of its own still running after ENDED_JOBS_QUIET are leftovers.
        if (!buildOnly && ((there && !this.noJobUses(name)) || !(await this.endLeftovers(name, now)))) return false;
        if (!there) return false;
        const busy = this.busyJobs();
        if (busy.size && (buildOnly || busy.has(name) || !(await this.unusedDuringJobs(name, dir)))) return false;
        for (const path of this.protectedDerivedData(new Set([name]))) {
          if (matchesTaskToken(path.toUpperCase(), name)) return false;
          if (busy.size && existsSync(path) && matchesTaskToken(realpathSync(path).toUpperCase(), name)) return false;
        }
        if (buildOnly) {
          if (this.free() >= LOW_FREE || this.desktops.size || this.sims?.held.has(name) || this.phone?.holder?.agent === name) return false;
          const build = join(dir, "DerivedData");
          for (const path of [dir, build]) {
            const info = await lstat(path);
            if (!info.isDirectory() || info.uid !== process.getuid?.()) return false;
          }
          const files = await this.listOpenFiles();
          if (!files?.includes("\0n/") || files.toLowerCase().includes(realpathSync(build).toLowerCase())) return false;
          await rm(build, { recursive: true, force: true });
          return true;
        }
        // Its folder says where its builds elsewhere are, so what says it goes last, once they are really gone: they wait
        // while others' jobs run, and a removal may fail halfway.
        const record = join(dir, ".derived-data");
        const builds = await this.buildsOf([name]);
        const recorded = new Set(readRecordedDerivedData(dir).map((path) => path.replace(/\/+$/, "")));
        for (const build of builds) if (!recorded.has(build)) appendFileSync(record, `${build}\n`);
        // One found here (`leftBehind`) had nothing pruned yet.
        if (builds.length || !this.prunedEnded.has(name)) await this.pruneTasksArtifacts([name], [name]);
        this.jobs.delete(name);
        this.sims?.end(name);
        if (now - (this.refusedAt(name) ?? -Infinity) < REFUSED_AGAIN) return false;
        if (builds.some((build) => existsSync(build))) {
          const rest = readdirSync(dir).filter((entry) => join(dir, entry) !== record);
          const failed = (await Promise.allSettled(rest.map((entry) => removeEndedFolder(join(dir, entry))))).filter((done) => done.status === "rejected");
          if (failed.length) throw (failed.find((done) => !refusal(done.reason)) ?? failed[0]!).reason;
          return rest.length > 0;
        }
        await removeEndedFolder(dir);
        return true;
      });
      if (!removed) return [];
      if (buildOnly) {
        console.info(`${new Date().toISOString()} INFO the Mac removed idle DerivedData while ${name} waits on CI elsewhere`);
        return [`${name}/DerivedData`];
      }
      this.refused.delete(name);
      console.info(`${new Date().toISOString()} INFO the Mac removed ended task's folder: ${name}`);
      return await pruneMirrors(this.root, [name]);
    } catch (error) {
      if (refusal(error) && !buildOnly) await this.noteRefused(name, now, error);
      else console.warn(`${new Date().toISOString()} WARN the Mac couldn't remove ended task's folder ${name}: ${String(error)}`);
      return [];
    } finally {
      this.removing.delete(name);
      removal.resolve();
    }
  }

  private refusedAt(name: string): number | undefined {
    const at = this.refused.get(name) ?? statSync(join(this.root, name, REFUSED), { throwIfNoEntry: false })?.mtimeMs;
    // The next try removes the file before it is refused again.
    if (at !== undefined) this.refused.set(name, at);
    return at;
  }

  /** macOS won't let what is left of ended task `name`'s folder go: said once, also over this node's restarts. */
  private async noteRefused(name: string, now: number, error: unknown): Promise<void> {
    const dir = join(this.root, name);
    const said = this.refusedAt(name) !== undefined;
    this.refused.set(name, now);
    try {
      writeFileSync(join(dir, REFUSED), "");
      utimesSync(join(dir, REFUSED), now / 1000, now / 1000);
    } catch {
      // A full disk: this node still knows.
    }
    if (said) return;
    const kb = parseInt((await exec(["du", "-sk", dir], 120_000)).stdout, 10);
    console.warn(`${new Date().toISOString()} WARN macOS refuses to let the Mac remove what is left of ended task ${name}'s folder${kb ? ` (${gb(kb * 1024)})` : ""}; it tries again once a day: ${String(error)}`);
  }

  /** The Mac's upkeep: old non-task sessions and builds in Xcode's own DerivedData go, then rebuildable caches
   * and idle non-task sessions while the disk is short of LOW_FREE. What went, by name. One runs at a time:
   * a caller while it runs gets its answer. */
  private housekeepWithBytes(now = Date.now(), need = BUILD_ROOM): Promise<{ gone: string[]; freedBytes: number }> {
    this.askPurge(now);
    this.keeping ??= inTurn(this.cacheTurns, "shared", async () => {
      const before = this.free();
      const busy = this.busy();
      const busyJobs = this.busyJobs();
      const old = now - FOLDER_DAYS * 86_400_000;
      const sessions = await sessionFolders(this.root);
      for (const { name } of sessions) {
        const dir = join(this.root, name);
        if (busyJobs.size || [...this.protectedDerivedData(new Set([name]))].some((path) => path.startsWith(`${dir}/`))) busy.add(name);
      }
      const stale = sessions.filter((f) => f.used < old && !busy.has(f.name)).map((f) => f.name);
      if (stale.length > 0) await this.pruneTasksArtifacts(stale, stale);
      const gone = await removeFolders(this.root, stale);
      if (this.xcodeData && !busyJobs.size) gone.push(...(await sweepXcode(this.xcodeData, FOLDER_DAYS, now)));
      gone.push(
        ...(await relieve(this.root, this.xcodeData, busy, this.freeBytes, now, {
          cacheHome: this.desktops.size ? undefined : this.cacheHome,
          inspectGradle: this.inspectGradle,
          pruneUnavailableSims: this.pruneUnavailableSims,
          eraseIdleSims: this.eraseIdleSims && (() => this.eraseIdleSims!(this.protectedSimUdids(new Set()))),
          moduleCache: this.moduleCache,
          busyJobs,
          openFiles: () => this.listOpenFiles(),
          buildRoom: need,
        })),
        ...(await this.freeOutput(now, need)),
      );
      const after = this.free();
      // Measuring takes a while on a full disk: the steps waiting on this sweep don't wait for it too.
      this.noting ??= this.noteHolders(after, need)
        .catch((e: unknown) => console.warn(`${new Date().toISOString()} WARN the Mac's disk holders were not noted {"error":${JSON.stringify(String(e))}}`))
        .finally(() => (this.noting = undefined));
      return { gone, freedBytes: Math.max(0, after - before) };
    }).finally(() => (this.keeping = undefined));
    return this.keeping;
  }

  /** Below ROOM_FREE, well before a build has to wait, asks macOS for the space its search index can give back. It
   * takes minutes, so nothing waits for it. One that freed next to nothing isn't repeated for PURGE_AGAIN. */
  private askPurge(now: number): void {
    if (!this.purgeIndex || this.purging || now < this.purgeAfter || this.free() >= ROOM_FREE) return;
    this.purging = this.purgeIndex(PURGE)
      .catch((e: unknown) => {
        console.warn(`${new Date().toISOString()} WARN macOS wasn't asked for its search index's space {"error":${JSON.stringify(String(e))}}`);
        return 0;
      })
      .then((freed) => {
        this.purging = undefined;
        if (freed < PURGE / 5) this.purgeAfter = now + PURGE_AGAIN;
        else console.info(`${new Date().toISOString()} INFO macOS freed ${(freed / 1e9).toFixed(1)} GB of its search index`);
      });
  }

  /** The note of what holds the disk being written, at most one at a time. */
  private noting: Promise<void> | undefined;
  /** What the last note says, and when it was taken. */
  private noted: { line: string; at: number } | undefined;

  /**
   * While the disk is still short of BUILD_ROOM after a sweep, notes in `holdersFile` what holds it, biggest first, so a
   * build refused for room (disk.ts `reserveMacDisk`) and a step refused under the floor say what to free, not only
   * that nothing could be. Gone once there is room again.
   */
  private async noteHolders(free: number, need: number): Promise<void> {
    const file = this.holdersFile;
    if (!file) return;
    if (free >= need) {
      this.noted = undefined;
      rmSync(file, { force: true });
      return;
    }
    const line = await this.holders();
    if (!line) return;
    // Also in memory: a full disk may not take the file.
    this.noted = { line, at: Date.now() };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${line}\n`);
  }

  /** What holds the Mac's disk among what fleetd knows, biggest first: agents' folders (running ones said so), builds,
   * simulators and caches. Undefined when `du` can't say. */
  async holders(): Promise<string | undefined> {
    const busy = this.busy();
    const named = new Map<string, string>();
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      if (name === ".mirrors") named.set(join(this.root, name), "project mirrors");
      else if (name === ".cache") named.set(join(this.root, name), "the agents' shared cache");
      else if (!name.startsWith(".")) named.set(join(this.root, name), `${name}'s folder${busy.has(name) ? " (in use)" : TASK_ID.test(name) ? " (kept until its task ends)" : ""}`);
    }
    if (this.xcodeData) named.set(this.xcodeData, "Xcode's own DerivedData");
    if (this.cacheHome) {
      named.set(join(this.cacheHome, "Library/Developer/CoreSimulator/Devices"), "Xcode's simulators");
      named.set(join(this.cacheHome, "Library/Caches"), "app caches");
      named.set(join(this.cacheHome, ".cache"), "tools' caches in ~/.cache");
    }
    for (const [path, label] of this.extraHolders ?? []) named.set(path, label);
    const paths = [...named.keys()].filter((p) => existsSync(p));
    if (!paths.length) return undefined;
    // Some files du can't read (a simulator's own) only make it complain: what it could count still counts.
    const child = Bun.spawn(["du", "-sk", ...paths], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 120_000 });
    const out = await new Response(child.stdout).text().catch(() => "");
    await child.exited;
    const sizes: { label: string; bytes: number }[] = [];
    for (const row of out.split("\n")) {
      const m = /^(\d+)\t(.+)$/.exec(row);
      const label = m && named.get(m[2]!);
      if (m && label) sizes.push({ label, bytes: Number(m[1]) * 1024 });
    }
    const top = sizes.filter((s) => s.bytes >= this.holderMin).sort((a, b) => b.bytes - a.bytes).slice(0, 6);
    if (!top.length) return undefined;
    return `What holds the space: ${top.map((s) => `${s.label} ${gb(s.bytes)}`).join(", ")}.`;
  }

  /** The last sweep's note of what holds the disk; undefined without one. */
  whoHolds(): string | undefined {
    if (this.noted && this.noted.at >= Date.now() - HOLDERS_FRESH) return this.noted.line;
    return this.holdersFile ? readHolders(this.holdersFile) : undefined;
  }

  /** `whoHolds` as a sentence after a refusal. */
  private heldBy(): string {
    const note = this.whoHolds();
    return note ? ` ${note}` : "";
  }

  housekeep(now = Date.now()): Promise<string[]> {
    return this.housekeepWithBytes(now).then((r) => r.gone);
  }

  /** A sweep of its own for a build that needs `need` bytes free, not one already under way for less. */
  async makeRoom(need: number): Promise<void> {
    await this.keeping?.catch(() => undefined);
    await this.housekeepWithBytes(Date.now(), need);
  }

  /** `makeRoom` for a simulator; still short, what holds the disk is noted once this ends. */
  async makeSimRoom(need: number): Promise<void> {
    await this.makeRoom(need);
    if (this.free() < need && !this.whoHolds()) await this.noting;
  }

  holdDesktop(id: string): Promise<void> {
    return inTurn(this.cacheTurns, "shared", async () => {
      this.desktops.add(id);
    });
  }

  releaseDesktop(id: string): void {
    this.desktops.delete(id);
  }

  /** Free bytes where the agents' folders are; unknown reads as plenty. */
  free(): number {
    try {
      return this.freeBytes(existsSync(this.root) ? this.root : dirname(this.root));
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  /**
   * Room for a step that writes: short of LOW_FREE the upkeep starts; short of BUILD_ROOM (where builds are refused)
   * the step waits for it, so a build goes on once fleetd freed what it could; still under FLOOR after it, allows only
   * the cleanup command allowlist (`isCleanupCommand`) while refusing every other write plainly with what fleetd freed,
   * what's left, what holds the disk, and what the agent may run.
   */
  async room(step?: Step): Promise<void> {
    if (step?.step === "run" && inspection(splitSimpleCommand(step.args.join(" ")))) return;
    if (this.free() >= LOW_FREE) return;
    const keeping = this.housekeepWithBytes().catch((e: unknown) => {
      console.warn(`${new Date().toISOString()} WARN the Mac's agent folders were not swept {"error":${JSON.stringify(String(e))}}`);
      return { gone: [] as string[], freedBytes: 0 };
    });
    if (this.free() >= BUILD_ROOM) return;
    const { gone, freedBytes } = await keeping;
    const left = this.free();
    if (left >= FLOOR) return;
    if (step?.step === "run" && this.checkCleanup(step.args)) return;
    const named = gone.length > 8 ? `${gone.slice(0, 8).join(", ")} and ${gone.length - 8} more` : gone.join(", ");
    const freed =
      gone.length === 0
        ? "fleetd checked its folders and rebuildable caches and found nothing left to free"
        : freedBytes >= 100e6
          ? `fleetd freed ${named} (${gb(freedBytes)}) first`
          : `fleetd freed ${named} first`;
    throw new ToolError(
      "failed",
      `${this.called()} has ${gb(left)} free on its disk, under the ${gb(FLOOR)} floor; ${freed}.${this.heldBy()}`,
      `you can still run disk inspection and cleanup via mac run (${CLEANUP_HINT}); otherwise do without the Mac and say so in your result (${settingsPath("Machines")} shows its disk)`,
    );
  }

  /**
   * At the node's start: the jobs a node before started are their agents' again, those still running watched to their
   * end (job.ts holds them through the restart); a log without its record (an older node's, whose jobs ended with
   * it) goes.
   */
  adoptJobs(): void {
    const storage = storageAt(this.root);
    const leased = storage?.macLogs(this.root) ?? [];
    const relays = new Map<string, number>();
    let inspected = false;
    if (leased.length) {
      const snapshot = Bun.spawnSync(["ps", "-axww", "-o", "pid=,command="], { stdout: "pipe", stderr: "ignore" });
      if (snapshot.exitCode === 0) {
        inspected = true;
        const lines = snapshot.stdout.toString().split("\n");
        for (const log of leased) {
          const suffix = ` ${log} ${log.slice(0, -4)}.end`;
          const line = lines.find((row) => row.endsWith(suffix));
          if (line) relays.set(log, parseInt(line, 10));
          else if (!existsSync(log) || !existsSync(`${log.slice(0, -4)}.json`)) storage?.release(`mac:${log}`);
        }
      }
    }
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const dir = join(this.root, name);
      const jobs = join(dir, "jobs");
      let files: string[];
      try {
        files = readdirSync(jobs);
      } catch {
        continue;
      }
      let at: Date | undefined;
      try {
        at = statSync(dir).mtime;
      } catch {}
      const kept = new Set<string>();
      const records = new Set(files.filter((file) => file.endsWith(".json")));
      for (const log of relays.keys()) if (dirname(log) === jobs) records.add(`${basename(log, ".log")}.json`);
      for (const file of records) {
        const n = /^([0-9]+)\.json$/.exec(file)?.[1];
        if (!n) continue;
        const log = join(jobs, `${n}.log`);
        const end = join(jobs, `${n}.end`);
        let record: JobRecord;
        try {
          record = JSON.parse(readFileSync(join(jobs, file), "utf8")) as JobRecord;
          if (!Number.isInteger(record.pid) || !existsSync(log)) throw new Error("Incomplete job record");
        } catch {
          const pid = relays.get(log);
          if (!pid) {
            if (inspected) storage?.release(`mac:${log}`);
            continue;
          }
          record = { pid, startedMs: this.clock(), command: "Recovered Mac job", background: true, project: name, cleanup: true, cwd: this.root };
        }
        let mine = this.jobs.get(name);
        if (!mine) this.jobs.set(name, (mine = { project: record.project, next: 0, jobs: new Map() }));
        mine.next = Math.max(mine.next, Number(n));
        const cleanup = record.cleanup ?? (typeof record.command !== "string" || record.command.includes("***") ||
          (!inspection(splitSimpleCommand(record.command)) && isCleanupCommand([record.command], this.cacheHome)));
        const entry: Job = { cwd: record.cwd, command: record.command, taskRefs: record.taskRefs, cleanup, background: record.background, startedMs: record.startedMs, pid: record.pid, log, end, exit: undefined, followed: Date.now() };
        mine.jobs.set(Number(n), entry);
        for (const f of [file, `${n}.log`, `${n}.end`]) kept.add(f);
        // Its relay, by its pid and the log it holds: a pid another process took since is never its.
        if (!existsSync(end) && (relays.get(log) === record.pid || relayOf(record.pid, `/${name}/jobs/${n}.log`))) {
          if (record.cwd) storageAt(record.cwd)?.leaseCheckout(record.cwd, `mac:${log}`);
          else if (this.own) {
            const storage = storageAt(this.root);
            for (const checkout of storage?.entries() ?? []) if (checkout.kind === "worktree") storage?.lease(checkout.owner, `mac:${log}`);
          }
          void this.watch(name, entry);
          if (!record.background) void this.endUnfollowed(name, Number(n));
        } else this.finish(name, entry);
      }
      for (const file of files) if (!kept.has(file)) rmSync(join(jobs, file), { recursive: true, force: true });
      // The folder's own time stays: an older node's folder without `.used` goes by it (`usedAt`), and a removal here
      // at each start kept it new for ever (T2970 on Nov 26).
      if (at) utimesSync(dir, at, at);
    }
  }

  /** The node stops: its jobs run on (job.ts) for the next node to take back (`adoptJobs`). */
  stop(): void {
    this.stopped = true;
    for (const name of this.usedFrom.keys()) this.noteUsed(name);
  }

  /** Every job ends: for tests, and a Mac that leaves. */
  endJobs(): void {
    for (const [agent, mine] of this.jobs) for (const job of mine.jobs.keys()) this.kill(agent, job);
  }
}

/** Whether `pid` runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/** Whether `pid` is the relay holding the job's `log` (job.ts), which its command line names: `/T1/jobs/1.log`, as agents'
 * folders may have moved since it started (spotlight.ts `workRoot`). */
function relayOf(pid: number, log: string): boolean {
  if (!alive(pid)) return false;
  const ps = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return ps.stdout.toString().includes(log);
}

const programKey = (p: Program) => `${p.pid} ${p.started}`;

/** A name fleetd gives an agent's folder: a task's id, or a session's. Only such a folder without `.used` is fleetd's. */
const OURS = /^(T[1-9][0-9]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** When a step last touched the agent's folder `dir` (its `.used`); a folder of fleetd's an older node made without
 * one goes by its own time (a Rust node's, Nov 10, held 7 GB to Nov 26); undefined for any other. */
function usedAt(dir: string): number | undefined {
  try {
    return statSync(join(dir, ".used")).mtimeMs;
  } catch {
    if (!OURS.test(basename(dir))) return undefined;
    try {
      return statSync(dir).mtimeMs;
    } catch {
      return undefined;
    }
  }
}

/** Only non-task sessions are candidates for local cleanup. Neither age nor disk pressure tells us a task ended. */
async function sessionFolders(root: string): Promise<{ name: string; used: number }[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const out: { name: string; used: number }[] = [];
  for (const name of names) {
    if (name.startsWith(".") || TASK_ID.test(name)) continue;
    const used = usedAt(join(root, name));
    if (used !== undefined) out.push({ name, used });
  }
  return out.sort((a, b) => a.used - b.used);
}

/** Removes non-task sessions under `root` nothing touched for `days` (by their `.used`), with their snapshots in the
 * mirrors, but none of `busy`'s. Off the event loop throughout (Rust runs it in `spawn_blocking`): a big folder's
 * removal or a mirror's `git gc` never stalls the node's link. */
export async function sweep(root: string, days: number, now = Date.now(), busy: Set<string> = new Set()): Promise<string[]> {
  const old = now - days * 86_400_000;
  return removeFolders(
    root,
    (await sessionFolders(root)).filter((f) => f.used < old && !busy.has(f.name)).map((f) => f.name),
  );
}

/** Removes non-task sessions under `root`, with their snapshots in the mirrors. */
async function removeFolders(root: string, names: string[]): Promise<string[]> {
  const gone: string[] = [];
  for (const name of names) {
    if (TASK_ID.test(name)) continue;
    await rm(join(root, name), { recursive: true, force: true });
    gone.push(name);
  }
  return pruneMirrors(root, gone);
}

async function pruneMirrors(root: string, gone: string[]): Promise<string[]> {
  if (gone.length === 0) return gone;
  let mirrors: string[];
  try {
    mirrors = await readdir(join(root, ".mirrors"));
  } catch {
    return gone;
  }
  for (const mirror of mirrors) {
    const dir = join(root, ".mirrors", mirror);
    const run = (args: string[]) => Bun.spawn(["git", "-C", dir, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
    for (const name of gone) await run(["update-ref", "-d", `refs/fleetd/${name}`]);
    await run(["worktree", "prune"]);
    await run(["gc", "--auto", "--quiet"]);
  }
  return gone;
}

/** When a build last wrote to `dir`, one of Xcode's DerivedData folders: the folder, its build logs or its build. */
async function builtAt(dir: string): Promise<number> {
  let at = 0;
  for (const sub of ["", "Logs/Build", "Build/Intermediates.noindex", "Build/Products"]) {
    try {
      at = Math.max(at, (await stat(join(dir, sub))).mtimeMs);
    } catch {}
  }
  return at;
}

/** Xcode's own DerivedData folders under `dir`, each with when a build last wrote to it, least recently first. */
async function xcodeBuilds(dir: string): Promise<{ name: string; at: number }[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: { name: string; at: number }[] = [];
  for (const name of names) out.push({ name, at: await builtAt(join(dir, name)) });
  return out.sort((a, b) => a.at - b.at);
}

/** Removes the builds in Xcode's own DerivedData `dir` no build wrote to for `days`: Xcode keeps them for ever. */
export async function sweepXcode(dir: string, days: number, now = Date.now()): Promise<string[]> {
  const old = now - days * 86_400_000;
  const gone: string[] = [];
  for (const b of await xcodeBuilds(dir)) {
    if (b.at >= old) continue;
    await rm(join(dir, b.name), { recursive: true, force: true });
    gone.push(`DerivedData/${b.name}`);
  }
  return gone;
}

/** Removes every entry inside real directory `dir` (never following a symlinked dir). Returns true if anything was removed. */
async function emptyDirContents(dir: string): Promise<boolean> {
  let st;
  try {
    st = await lstat(dir);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return false;
  }
  if (entries.length === 0) return false;
  let removed = false;
  for (const name of entries) {
    try {
      await removeEndedFolder(join(dir, name));
      removed = true;
    } catch {
      // Leave locked/in-use entries alone and keep clearing the rest.
    }
  }
  return removed;
}

async function inspectMac(argv: string[]): Promise<string | undefined> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000 });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return code === 0 && !stderr ? stdout : undefined;
}

async function clearIdleGradle(home: string, inspect = inspectMac): Promise<boolean> {
  const gradle = join(home, ".gradle");
  const cache = join(gradle, "caches");
  for (const dir of [gradle, cache]) {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return false;
  }
  if (!(await readdir(cache)).length) return false;
  const files = await inspect(["/usr/sbin/lsof", "-nP", "-Fn0"]);
  if (!files?.includes("\0n/") || files.toLowerCase().includes("/.gradle")) return false;
  const tools = await inspect(["/bin/ps", "-A", "-o", "comm="]);
  if (!tools?.trim() || /(?:^|\/)(?:java[^/\n]*|gradle[^/\n]*|android[^/\n]*|kotlinc[^/\n]*|ninja|cmake|adb|sdkmanager|aapt2?)$/im.test(tools)) return false;
  return emptyDirContents(cache);
}

export type RelieveOptions = {
  inspectGradle?: typeof inspectMac;
  /** Home directory on the agents' Mac where REBUILDABLE_CACHES live (absent on a person's own Mac). */
  cacheHome?: string;
  /** Prunes unavailable simulators (`xcrun simctl delete unavailable`); returns true when any were removed. */
  pruneUnavailableSims?: () => Promise<boolean>;
  /** Resets simulators unused for days (`eraseIdleSims`); returns true when any was. */
  eraseIdleSims?: () => Promise<boolean>;
  /** Clang's module cache, shared by every build on the agents' Mac. */
  moduleCache?: string;
  /** Agents currently running a `mac run` job (subset of `busy`, which also includes held simulators). */
  busyJobs?: Set<string>;
  /** The Mac's open files (`lsof -nP -Fn0`): while jobs run, a shared cache or build goes only when none is open in it. */
  openFiles?: () => Promise<string | undefined>;
  /** Free space the next build needs, what others reserved included (BUILD_ROOM with none). */
  buildRoom?: number;
};

/** When anything was last written in `dir` or its direct entries; 0 when it can't be read. */
async function writtenAt(dir: string): Promise<number> {
  let at = 0;
  try {
    at = (await stat(dir)).mtimeMs;
    for (const name of await readdir(dir)) at = Math.max(at, await stat(join(dir, name)).then((s) => s.mtimeMs, () => 0));
  } catch {}
  return at;
}

/**
 * While the disk holding `root` has less than LOW_FREE free, frees what fleetd and agents made until it has ROOM_FREE:
 * idle Xcode DerivedData builds, idle non-busy agents' DerivedData, unavailable simulators, safely rebuildable caches
 * (CoreSimulator caches/logs, CocoaPods, pnpm, npm, bun, Homebrew, SwiftPM, Xcode cache, etc.), idle agents' folders
 * (FREED), and the agents' shared cache. When still below BUILD_ROOM (where builds are refused), also frees idle
 * tools' caches in the Mac's ~/.cache that nothing has open, recent DerivedData for non-busy agents, Xcode's own DerivedData and `.cache`, so the Mac cannot deadlock on recent caches.
 * A job running doesn't stop it (Nov 22 to Dec 22, one job always ran and builds sat refused for hours): then a shared
 * cache or build goes only when no file in it is open and nothing wrote to it for ENDED_QUIET. Task folders and
 * `busy`'s folders are never touched. What went, by name.
 */
export async function relieve(
  root: string,
  xcodeData: string | undefined,
  busy: Set<string>,
  freeBytes: (path: string) => number,
  now = Date.now(),
  opts: RelieveOptions = {},
): Promise<string[]> {
  const free = () => {
    try {
      return freeBytes(root);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };
  const buildRoom = opts.buildRoom ?? BUILD_ROOM;
  if (free() >= Math.max(LOW_FREE, buildRoom)) return [];
  const idle = now - CACHE_IDLE;
  const jobsBusy = (opts.busyJobs ?? busy).size;
  let files: Promise<string> | undefined;
  /** Whether shared `path` may go now: always with no job running (`held`: and no simulator held); else only with no
   * file in it open (an unreadable list keeps it) and nothing written to it lately. */
  const unused = async (path: string, written?: number, held = false): Promise<boolean> => {
    if (!jobsBusy && !(held && busy.size)) return true;
    return closed(path, written);
  };
  /** Whether no file in `path` is open (an unreadable list keeps it) and nothing was written to it lately. */
  const closed = async (path: string, written?: number): Promise<boolean> => {
    if (!opts.openFiles) return false;
    files ??= opts.openFiles().then((f) => f?.toLowerCase() ?? "", () => "");
    const open = await files;
    if (!open.includes("\0n/")) return false;
    let real: string;
    try {
      real = realpathSync(path).toLowerCase();
    } catch {
      return false;
    }
    if (open.includes(`\0n${real}/`) || open.includes(`\0n${real}\0`)) return false;
    return (written ?? (await writtenAt(path))) < now - ENDED_QUIET;
  };
  const gone: string[] = [];
  const note = (label: string) => {
    if (!gone.includes(label)) gone.push(label);
  };
  for (const b of xcodeData ? await xcodeBuilds(xcodeData) : []) {
    if (free() >= ROOM_FREE) return gone;
    if (b.at >= idle || !(await unused(join(xcodeData!, b.name), b.at))) continue;
    await rm(join(xcodeData!, b.name), { recursive: true, force: true });
    note(`DerivedData/${b.name}`);
  }
  const allNonBusy = (await sessionFolders(root)).filter((f) => !busy.has(f.name));
  const idleAgents = allNonBusy.filter((f) => f.used < idle);
  for (const f of idleAgents) {
    if (free() >= ROOM_FREE) return gone;
    const data = join(root, f.name, "DerivedData");
    if (await emptyDirContents(data)) note(`${f.name}/DerivedData`);
  }
  if (free() < ROOM_FREE && opts.pruneUnavailableSims) {
    if (await opts.pruneUnavailableSims().catch(() => false)) note("unavailable simulators");
  }
  if (free() < ROOM_FREE && (await opts.eraseIdleSims?.().catch(() => false))) note("unused simulators' data");
  if (opts.cacheHome) {
    if (free() < ROOM_FREE && (await emptyLogs(join(opts.cacheHome, SIMULATOR_LOGS)))) note("CoreSimulator logs");
    const caches = REBUILDABLE_CACHES.map((c) => ({ path: join(opts.cacheHome!, c.rel), label: c.label }));
    if (opts.moduleCache) caches.push({ path: opts.moduleCache, label: "Clang module cache" });
    for (const { path, label } of caches) {
      if (free() >= ROOM_FREE) return gone;
      if (existsSync(path) && (await unused(path)) && (await emptyDirContents(path))) note(label);
    }
    if (!jobsBusy && free() < ROOM_FREE && await clearIdleGradle(opts.cacheHome, opts.inspectGradle).catch(() => false)) note("Gradle cache");
  }
  for (const f of idleAgents) {
    if (free() >= ROOM_FREE) return gone;
    const dir = join(root, f.name);
    // Nothing pushed there, or freed already.
    if (!existsSync(join(dir, "repo"))) continue;
    await removeFolders(root, [f.name]);
    // What the sweep goes by stays as it was, and the agent hears why its work is gone.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, FREED), "");
    writeFileSync(join(dir, ".used"), "");
    utimesSync(join(dir, ".used"), f.used / 1000, f.used / 1000);
    note(f.name);
  }
  const cache = join(root, ".cache");
  const cached: { name: string; at: number }[] = [];
  for (const name of await readdir(cache).catch(() => [] as string[])) {
    const at = await stat(join(cache, name)).then((s) => s.mtimeMs, () => now);
    if (at < idle) cached.push({ name, at });
  }
  for (const c of cached.sort((a, b) => a.at - b.at)) {
    if (free() >= ROOM_FREE) return gone;
    if (!(await unused(join(cache, c.name), c.at, true))) continue;
    await rm(join(cache, c.name), { recursive: true, force: true });
    note(`.cache/${c.name}`);
  }
  // Below the build line builds are refused: don't wait for CACHE_IDLE while one is held.
  if (free() >= buildRoom) return gone;
  // What tools left in the Mac's own ~/.cache, least recently written first: each entry nothing wrote to for
  // CACHE_IDLE and nothing has open, job or not (Dec 22: an Android SDK idle for 11 days held 5.9 GB there while
  // builds were refused). Tools fetch theirs again.
  if (opts.cacheHome) {
    const home = join(opts.cacheHome, ".cache");
    const caches: { name: string; at: number }[] = [];
    for (const name of await readdir(home).catch(() => [] as string[])) {
      const at = await writtenAt(join(home, name));
      if (at < idle) caches.push({ name, at });
    }
    for (const c of caches.sort((a, b) => a.at - b.at)) {
      if (free() >= ROOM_FREE) return gone;
      // Emptied, never removed: each job's HOME links its own `.cache/<tool>` to it (agent_home.ts).
      if (!(await closed(join(home, c.name), c.at))) continue;
      if (await emptyDirContents(join(home, c.name))) note(`~/.cache/${c.name}`);
    }
  }
  for (const f of allNonBusy) {
    if (free() >= ROOM_FREE) return gone;
    if (await emptyDirContents(join(root, f.name, "DerivedData"))) note(`${f.name}/DerivedData`);
    if (free() >= ROOM_FREE) return gone;
    if (await emptyDirContents(join(root, f.name, "tmp"))) note(`${f.name}/tmp`);
  }
  for (const b of xcodeData ? await xcodeBuilds(xcodeData) : []) {
    if (free() >= ROOM_FREE) return gone;
    if (!(await unused(join(xcodeData!, b.name), b.at))) continue;
    await rm(join(xcodeData!, b.name), { recursive: true, force: true });
    note(`DerivedData/${b.name}`);
  }
  for (const name of await readdir(cache).catch(() => [] as string[])) {
    if (free() >= ROOM_FREE) return gone;
    if (!(await unused(join(cache, name), undefined, true))) continue;
    await rm(join(cache, name), { recursive: true, force: true });
    note(".cache");
  }
  return gone;
}

function readFrom(path: string, offset: number, max: number): Uint8Array {
  if (!existsSync(path)) return new Uint8Array();
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const out = Buffer.alloc(Math.max(Math.min(max, size - offset), 0));
    if (out.length > 0) readSync(fd, out, 0, out.length, offset);
    return out;
  } finally {
    closeSync(fd);
  }
}

/** The snapshots of the project the Mac holds: the agent's own first, then the newest, at most HAVE_MAX. */
export async function haves(mirror: string, agent: string): Promise<string[]> {
  if (!existsSync(mirror)) return [];
  let listed = "";
  try {
    listed = await git(mirror, ["for-each-ref", "--sort=-committerdate", "--format=%(objectname)", "refs/fleetd/"]);
  } catch {
    // An empty mirror.
  }
  const out: string[] = [];
  try {
    const own = (await git(mirror, ["rev-parse", "--verify", "-q", `refs/fleetd/${agent}`])).trim();
    if (own) out.push(own);
  } catch {
    // No snapshot of its own yet.
  }
  for (const id of listed.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (!out.includes(id)) out.push(id);
    if (out.length === HAVE_MAX) break;
  }
  return out;
}

/** One piece of a file the next step reads: the first starts it again, each other follows the last. */
export function put(path: string, offset: number, data: Uint8Array): Done {
  if (data.length > PIECE || offset + data.length > PUSH_MAX) throw refuse("the push is larger than the Mac takes");
  const fd = openSync(path, offset === 0 ? "w" : existsSync(path) ? "r+" : "w");
  try {
    const size = fstatSync(fd).size;
    if (size < offset) throw refuse(`the piece starts at ${offset}, and the Mac has ${size} bytes of it`);
    ftruncateSync(fd, offset);
    writeSync(fd, data, 0, data.length, offset);
  } finally {
    closeSync(fd);
  }
  return { step: "put", bytes: offset + data.length };
}

const snapshotId = (id: string) => (id.length === 40 || id.length === 64) && /^[0-9a-fA-F]+$/.test(id);

/** Each mirror's checkouts, one after another, as when they ran on the event loop. */
const mirrorTurns = new Map<string, Promise<unknown>>();

/**
 * The agent's `repo/` becomes `snapshot`: the pack goes into the project's mirror first, the snapshot is kept there
 * under the agent's name, and the worktree is checked out at it. Files git ignores (builds, node_modules) stay.
 */
export const checkout = (mirror: string, repo: string, name: string, snapshot: string, pack: string | undefined): Promise<Done> =>
  inTurn(mirrorTurns, mirror, () => checkoutNow(mirror, repo, name, snapshot, pack));

async function checkoutNow(mirror: string, repo: string, name: string, snapshot: string, pack: string | undefined): Promise<Done> {
  if (!snapshotId(snapshot)) throw refuse(`${snapshot} is not a commit id`);
  if (!existsSync(mirror)) {
    mkdirSync(mirror, { recursive: true });
    await git(mirror, ["init", "--quiet", "--bare"]);
  }
  const commit = `${snapshot}^{commit}`;
  const has = () => git(mirror, ["cat-file", "-e", commit]).then(
    () => true,
    () => false,
  );
  // A checkout sent again after its answer was lost: its pack went into the mirror already.
  if (pack !== undefined && !(!existsSync(pack) && (await has()))) {
    if (!existsSync(pack)) throw refuse("the push's pack is missing", "run mac push again");
    const out = await run(["git", "-C", mirror, "index-pack", "--stdin", "--fix-thin"], Bun.file(pack));
    rmSync(pack, { force: true });
    if (out.code !== 0) {
      throw new ToolError("failed", `the push's pack didn't index: ${out.stderr.trim()}`, "run mac push again");
    }
  }
  if (!(await has())) throw refuse("the Mac doesn't have that snapshot", "run mac push again");
  await git(mirror, ["update-ref", `refs/fleetd/${name}`, snapshot]);
  let fresh = !existsSync(join(repo, ".git"));
  if (!fresh) {
    try {
      await git(repo, ["rev-parse", "--git-dir"]);
    } catch {
      fresh = true;
    }
  }
  if (fresh) {
    await rm(repo, { recursive: true, force: true });
    try {
      await git(mirror, ["worktree", "prune"]);
    } catch {
      // Nothing to prune.
    }
    await git(mirror, ["worktree", "add", "--force", "--detach", repo, snapshot]);
    await shareCheckout(repo, join(mirror, "fleetd-template"), git);
  } else {
    await git(repo, ["checkout", "--quiet", "--force", "--detach", snapshot]);
    await git(repo, ["clean", "-fdq"]);
  }
  return { step: "checkout", folder: repo };
}

/** A path the agent named: inside its own folder only (or, on its own Mac, `worktree` too: its `repo`), relative
 * ones from `repo/`. */
export function inside(dir: string, repo: string, path: string, worktree = false): string {
  const full = isAbsolute(path) ? path : join(repo, path);
  let real: string;
  try {
    real = realpathSync(full);
  } catch {
    throw refuse(`${path} isn't on the Mac`);
  }
  let home = dir;
  try {
    home = realpathSync(dir);
  } catch {
    // As it is.
  }
  const under = (top: string) => real === top || real.startsWith(`${top}/`);
  if (!under(home) && !(worktree && under(realpathSync(repo)))) {
    throw refuse(`${path} is outside your folder on the Mac (${dir})`, "copy it into your folder with mac run first");
  }
  return real;
}

/** One piece of a file in the agent's folder, or of a folder packed as a tar.gz (the first piece packs it). */
export async function get(dir: string, repo: string, path: string, offset: number, raw: boolean, worktree = false): Promise<[Done, Uint8Array]> {
  const real = inside(dir, repo, path, worktree);
  const folder = statSync(real).isDirectory();
  let source = real;
  if (folder) {
    const tag = createHash("sha256").update(real).digest("hex").slice(0, 16);
    source = join(dir, "out", `pull-${tag}.tgz`);
    if (offset === 0) {
      // Links followed: what comes back holds files and folders only.
      const out = await run(["tar", "-czhf", source, "-C", dirname(real), basename(real)]);
      if (out.code !== 0) throw new ToolError("failed", `${path} wasn't packed: ${out.stderr.trim()}`);
    }
  }
  const total = existsSync(source) ? statSync(source).size : 0;
  if (total > PULL_MAX) {
    throw refuse(`${path} is ${total >> 20} MB, more than a pull brings back (${PULL_MAX >> 20} MB)`);
  }
  const data = readFrom(source, offset, PIECE);
  if (folder && offset + data.length >= total) rmSync(source, { force: true });
  if (raw) return [{ step: "get", dataB64: "", total, folder }, data];
  return [{ step: "get", dataB64: Buffer.from(data).toString("base64"), total, folder }, new Uint8Array()];
}
