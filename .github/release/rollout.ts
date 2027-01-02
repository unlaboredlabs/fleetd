// The rollout of fleetd's builds (D701). Each numbered build is a release of its own, `build-<number>` (publish.sh):
// its pinned files, never replaced, and its feeds. rollout.json, on the edge release, lists the builds machines may run,
// newest first, with how far each got (fleetd/src/update/rollout.ts reads it on every hub, and downloads a build from
// its own release). Run with bun from the repo root, with gh logged in to the repo (GH_TOKEN); every write reads
// rollout.json back and tries again if another write crossed it.
//
// Each rollout.json written goes up signed too, as rollout.signed (sign.sh, with UPDATES_PRIVATE_KEY_PEM; a fork
// without the key writes none): the file machines take the rollout from (fleetd/src/update/signed.ts), which goes up
// first, and which the read back must find holding the same rollout. Each write also gives the rollout a higher
// `serial`, so a machine can tell a rollout older than one it has read. Once edge has a rollout.signed, every run
// reads the rollout from it, checked (sign.sh verify), and stops when it doesn't check: what a run signs is what an
// earlier run signed, changed by this script's rules. A rollout.json that holds anything else is written again from it.
// In fleetd's own repo a rollout.json with no rollout.signed beside it is not read either: the run stops.
//
//   rollout.ts add              publish.sh, in dist/, once the build's release is up: lists the build (BUILD, VERSION,
//                               RELEASE_SHA; release.json and changes.json beside it) with its plain-words what's new
//   rollout.ts pass <build>     <build> passed the self-check on a throwaway workspace (rollout.yml, which first-ring.yml
//                               starts)
//   rollout.ts tick             every 10 minutes (rollout.yml): the first ring's gate, then what the desktop app's
//                               and the phone's feeds offer, stage by stage; builds no longer listed lose their files
//   rollout.ts halt <build>     nobody new takes <build>
//   rollout.ts pull <build>     everyone on <build> goes back to the build before it
//   rollout.ts app-pull <build> only <build>'s desktop app: the feeds offer the app before it, and apps on it step
//                               back to that, whichever build built it; hubs keep the build
//   rollout.ts resume <build>   undoes a halt, a pull or an app-pull
//   rollout.ts urgent <build>   an urgent fix: <build> goes to everyone at once, without the first ring or the stages
//                               (hubs on Update speed Steady still wait their 2 days)
//   rollout.ts moving           exits 0 while a build waits on the gate or hasn't reached everyone yet, or a phone
//                               update hasn't
//   rollout.ts phone-add <tar>  mobile-release.yml's update job: lists the phone update the package holds (RELEASE_SHA,
//                               its commit) and serves its first stage
//   rollout.ts phone-halt|phone-pull|phone-resume|phone-urgent <update id>
//                               the same flags for a phone update (phone-rollout.ts says what each serves)
//
// With ROLLOUT_DRY_RUN=1 it reads edge as it is and writes nothing: each write is said instead, and read back by the
// rest of the run as if made, so `halt` then `resume` show which feeds and stages would move, a drill on the real
// rollout that nobody notices.
//
// The first ring: a build passes once a throwaway workspace and node passed the self-check on it (first-ring.ts, on a
// GitHub runner after each edge build: no machine of ours, so none that is off holds builds back) and the cloud runs it
// (its public /version names a fleetd commit that holds the build's, with every instance settled). A stale cloud never
// holds everyone back: when the cloud's fleetd is more than 6 hours old, doesn't say, or hasn't taken the build 2 hours
// after the self-check passed, the build passes without it and says so in `cloud`.
//
// The desktop app takes each build as soon as it is listed (`add`, as publish.sh's first step after the build's own
// release is up), every app at once: no first ring, no cloud wait and no stages. The first ring's self-check runs the
// hub and the node on Linux, never the desktop app, which the edge build already launched, checked with Gatekeeper and
// updated from a local feed (build-release.yml's desktop-macos), and which stops a bad build itself
// (app/desktop/src/main/update-guard.ts: a new version that keeps failing goes back to the one before and is skipped).
// A halt, a pull or an app-pull still takes a build off the desktop feeds. Apps read their feed on edge by their bucket
// (app/desktop/src/main/update-stage.ts): stage10-*.yml, stage50-*.yml or latest-*.yml, which all offer that same
// build now: the feed of the newest listed build (a build that didn't change the app has none: the build that built
// its app's, listed while it is, `feedBuild`), its files named by their full address in that build's release. The phone's
// over-the-air updates go out after each merge (mobile-release.yml, D800) through stages of their own, by install
// (phone-rollout.ts): every tick writes what each serves to R2 (site/mobile-updates.mjs) and edge's mobile-updates.tar.gz.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseRollout, percentAt, STAGES, type Rollout, type RolloutBuild } from "../../fleetd/src/update/rollout.ts";
import { versionCmp } from "../../fleetd/src/update/version.ts";
import { httpStatus, transient } from "../../fleetd/src/hub/train/github.ts";
import { cloudPulls, packageOf, parsePhoneRollout, phoneMoving, PLATFORMS as PHONE_PLATFORMS, prunePhone, served, servedText, updateOf, writeServed, type CloudErrors, type PhoneRollout, type PhoneUpdate } from "./phone-rollout.ts";

const HOUR = 3_600_000;
const TAG = "edge";
/** Builds listed at most; a build no longer listed loses its release's files. */
export const MAX_BUILDS = 60;
/** How long a build stays listed, with its files, after the next one came out: a download begun on it ends. Only an
 * urgent build (everyone's at once) leaves the ones before it less than that by itself. */
const SUPERSEDED_MS = 2 * HOUR;
/** How far back builds stay for Update speed Steady: one per 6 hours, the newest that passed in each. */
export const KEEP_MS = 3 * 24 * HOUR;
const SLOT_MS = 6 * HOUR;
export const CLOUD_URL = process.env.FLEETD_CLOUD_VERSION_URL ?? "https://app.fleetd.dev/version";
/** The cloud's per-update totals of its teams' phone error reports (phone-rollout.ts' `CloudErrors`). */
export const CLOUD_PHONE_ERRORS_URL = process.env.FLEETD_CLOUD_PHONE_ERRORS_URL ?? "https://app.fleetd.dev/phone-errors";
export const CLOUD_STALE_MS = 6 * HOUR;
export const CLOUD_WAIT_MS = 2 * HOUR;
/** The CLI's builds hubs and nodes download, each under its pinned name in the build's release. */
const CLI = /^fleetd-bun-(linux|darwin)-[a-z0-9]+$/;
/** The desktop app's Linux packages. */
const LINUX_APP = /^fleetd-desktop-linux-[a-z0-9_]+\.AppImage$/;
const REPO = process.env.GITHUB_REPOSITORY ?? "unlaboredlabs/fleetd";
/** A drill: edge read as it is, nothing written (the header). */
const DRY = process.env.ROLLOUT_DRY_RUN === "1";
/** What a dry run would have written to edge, by name: the rest of the run reads it in place of edge's. */
const dryWritten = new Map<string, string>();
/** A build's own release. */
export const releaseOf = (build: string) => `build-${build}`;

/** A build's feed as edge serves it: its files by their full address in the build's release. */
export const absolute = (feed: string, build: string) =>
  feed.replace(/^(  - url: |path: )(?!https:)(.+)$/gm, `$1https://github.com/${REPO}/releases/download/${releaseOf(build)}/$2`);
/** The desktop app's stage feeds, each with the share a build must have reached (`desktopPercent`: all of them, once
 * the build is listed). */
export const FEEDS: readonly { name: string; percent: number }[] = [
  { name: "stage10", percent: 10 },
  { name: "stage50", percent: 50 },
  { name: "latest", percent: 100 },
];
const PLATFORMS = ["mac", "linux"] as const;

const ms = (iso: string | undefined) => (iso === undefined ? Number.NaN : Date.parse(iso));
const iso = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A day-numbered build's number, from before release.version-scheme. */
const DAY_NUMBERED_BUILD = /^\d{4}\.\d{1,2}\.\d{1,2}\.\d+$/;
/** A build number as the rollout lists it: `0.9.4` (release.version-scheme), or a day-numbered one from before. */
export const BUILD_NUMBER = /^(?:\d+\.\d+\.\d+|\d{4}\.\d{1,2}\.\d{1,2}\.\d+)$/;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A build's heading: its number and the UTC day it was published, "0.9.4 · Nov 23"; a day-numbered build's number
 * already says its day. */
export const heading = (b: Pick<RolloutBuild, "build" | "publishedAt">) => {
  const at = new Date(ms(b.publishedAt));
  return Number.isNaN(at.getTime()) || b.build.split(".").length !== 3 ? b.build : `${b.build} · ${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}`;
};

/**
 * A merged change's subject in plain words: without its `type(scope): ` prefix, its workstream and its PR number, and
 * starting with a capital. A train batch (`batch: a (#1); b (#2)`) is each of its changes.
 */
export function plainNotes(subjects: string[]): string[] {
  const out: string[] = [];
  for (const subject of subjects) {
    const parts = subject.startsWith("batch: ") ? subject.slice(7).split(/;\s+/) : [subject];
    for (let s of parts) {
      s = s.replace(/^(?:feat|fix|chore|ci|docs|perf|refactor|test|build|style|revert)(?:\([^)]*\))?!?:\s*/i, "");
      s = s.replace(/(?:\s*\((?:#\d+|W\d+)\))+\s*$/g, "").replace(/\s*\(W\d+\)/g, "").trim();
      if (s === "" || /^Merge /.test(s)) continue;
      out.push(s[0]!.toUpperCase() + s.slice(1));
    }
  }
  return out;
}

/** The builds to keep, newest first: every build up to the newest that reached everyone, any whose next one came out in
 * the last 2 hours (SUPERSEDED_MS), one good build before that to go back to, and for Steady, the newest passed build of
 * each 6 hours of the last 3 days; MAX_BUILDS at most. And the build that built each kept build's desktop app, its
 * feed's files (`feedBuild`), whether it passed itself or not. */
export function prune(builds: RolloutBuild[], now: number): RolloutBuild[] {
  const good = (b: RolloutBuild) => b.haltedAt === undefined && b.pulledAt === undefined;
  // A day-numbered build (2026.11.23.x, eleven of them) stays listed for good: a hub on one, from before 0.MINOR.PATCH,
  // orders a build that isn't listed by its minute stamp, which a 0.9.x version hasn't, so it finds 0.9.x newer only
  // while its own build is listed (fleetd/src/update/rollout.ts `pick`), however long it was away.
  const dayNumbered = (b: RolloutBuild) => DAY_NUMBERED_BUILD.test(b.build);
  const full = builds.findIndex((b) => good(b) && percentAt(b, now) === 100);
  const fallback = full < 0 ? -1 : builds.findIndex((b, i) => i > full && good(b) && b.passedAt !== undefined);
  const slots = new Set<number>();
  const kept = builds.filter((b, i) => {
    if (dayNumbered(b) || (full < 0 ? now - ms(b.publishedAt) < KEEP_MS : i <= full)) return true;
    if (i > 0 && now - ms(builds[i - 1]!.publishedAt) < SUPERSEDED_MS) return true;
    const slot = Math.floor(ms(b.publishedAt) / SLOT_MS);
    if (i === fallback) {
      slots.add(slot);
      return true;
    }
    // Steady's: never a build that was halted once.
    if (!(now - ms(b.publishedAt) < KEEP_MS) || !good(b) || b.wasHalted === true || b.passedAt === undefined || slots.has(slot)) return false;
    slots.add(slot);
    return true;
  });
  const capped = kept.filter((b, i) => i < MAX_BUILDS || dayNumbered(b));
  // A build that didn't change the app has no app files of its own. On Nov 28, 0.9.61 came out 7 minutes after 0.9.60
  // built the app and passed instead of it; dropping 0.9.60 took its app's files, and every feed went back to 0.9.42.
  const apps = new Set(capped.map((b) => b.appVersion));
  return builds.filter((b) => capped.includes(b) || apps.has(b.version));
}

/** What the cloud says it runs. */
export type Cloud = { kind: "runs"; fleetd: string } | { kind: "unsettled" } | { kind: "silent"; why: string };

/** How the first ring's cloud check goes for `b`: passed, skipped (with why), or wait. */
export type CloudVerdict = { pass: true; words: string } | { pass: false };

/**
 * The cloud's half of the first ring. `contains(a, b)`: commit b holds commit a. `dateOf`: a commit's time, ms, or
 * undefined when unknown.
 */
export function cloudVerdict(
  b: RolloutBuild,
  cloud: Cloud,
  now: number,
  contains: (a: string, b: string) => boolean,
  dateOf: (commit: string) => number | undefined,
): CloudVerdict {
  if (cloud.kind === "silent") return { pass: true, words: `skipped: the cloud ${cloud.why}` };
  if (cloud.kind === "runs") {
    if (contains(b.commit, cloud.fleetd)) return { pass: true, words: "the cloud runs it" };
    const at = dateOf(cloud.fleetd);
    if (at !== undefined && now - at > CLOUD_STALE_MS) {
      return { pass: true, words: `skipped: the cloud runs fleetd from ${iso(at)}, more than 6 hours older, so it didn't take this build` };
    }
  }
  if (now - ms(b.hubPassedAt) >= CLOUD_WAIT_MS) return { pass: true, words: "skipped: the cloud didn't take this build within 2 hours" };
  return { pass: false };
}

/** The first ring's gate over every build that waits on it; whether anything changed. */
export function gate(r: Rollout, cloud: () => Cloud, now: number, contains: (a: string, b: string) => boolean, dateOf: (c: string) => number | undefined): boolean {
  let said: Cloud | undefined;
  let changed = false;
  for (const b of r.builds) {
    if (b.passedAt !== undefined || b.hubPassedAt === undefined || b.haltedAt !== undefined || b.pulledAt !== undefined) continue;
    said ??= cloud();
    const v = cloudVerdict(b, said, now, contains, dateOf);
    if (!v.pass) continue;
    b.cloud = v.words;
    b.passedAt = iso(now);
    changed = true;
  }
  return changed;
}

/** Where each feed comes from: the newest build that reached its stage, or undefined for edge's own latest-*.yml (no
 * build reached the stage yet; latest itself is then left as it is). */
export function stageSources(r: Rollout, now: number, hasFeed: (build: string) => boolean): { feed: string; from: string | undefined }[] {
  return FEEDS.map((f) => ({ feed: f.name, from: feedBuild(r, f.percent, now, hasFeed) }));
}

/** A feed as the nightly copy serves it: its version nightly-named, which apps from before Edge's rename compare. */
export const nightlyFeed = (feed: string) => feed.replace(/^(version: .*)-edge\./m, "$1-nightly.");

/** How far a build got for the desktop apps: everyone, once it is listed (see the top). Until Dec 10 2026 it waited for
 * the first ring's self-check, which checks the hub and the node only and passed 1.4 minutes after the edge run ended;
 * the first ring, the cloud's half of the gate and the stages hold hubs only. A halted or pulled build is off the
 * feeds all the same (`feedBuild`). */
export const desktopPercent = (_b: RolloutBuild): number => 100;

/**
 * The build whose desktop feed `percent` of apps get: the one that built the app of the newest build that reached them
 * (listed with its `appVersion` as its version; for a build that doesn't say, the nearest older build with a feed).
 * When that app's build isn't listed with its files, or was halted or pulled (newer builds that carry its app go on
 * carrying it), the next older build that reached them: so a feed never offers an app that didn't come with a build
 * that reached them, like a pulled one in between, and pulling a bad app takes it off the feeds.
 */
export function feedBuild(r: Rollout, percent: number, _now: number, hasFeed: (build: string) => boolean): string | undefined {
  const good = (b: RolloutBuild) => b.haltedAt === undefined && b.pulledAt === undefined;
  const appPulled = (version: string) => r.builds.some((x) => (x.appVersion ?? x.version) === version && x.appPulledAt !== undefined);
  for (const [i, b] of r.builds.entries()) {
    if (!good(b) || desktopPercent(b) < percent) continue;
    const app = b.appVersion === undefined ? r.builds.slice(i).find((x) => hasFeed(x.build)) : r.builds.find((x) => x.version === b.appVersion);
    // An app pulled alone (`app-pull`) is off the feeds as a pulled build's is, by whichever build carrying it was named.
    if (app !== undefined && good(app) && !appPulled(app.version) && hasFeed(app.build)) return app.build;
  }
  return undefined;
}

/**
 * Something is still moving: a build that passed the self-check waits on the cloud's half of the first ring's gate, or one that passed hasn't
 * reached everyone yet. The rollout workflow ticks on while it is (`rollout.ts moving`), since GitHub's schedule alone
 * can lag by hours.
 */
export function moving(r: Rollout, now: number): boolean {
  return r.builds.some(
    (b) =>
      b.haltedAt === undefined &&
      b.pulledAt === undefined &&
      ((b.hubPassedAt !== undefined && b.passedAt === undefined) || (b.passedAt !== undefined && percentAt(b, now) < 100)),
  );
}

/** The release's notes: the newest builds, each with how far it got and its what's new. */
export function releaseNotes(r: Rollout, now: number): string {
  const lines = [
    "Every green build of main is a release, numbered 0.MINOR.PATCH. A build goes to a throwaway workspace's self-check and the cloud first, then to everyone in stages: " +
      `${STAGES.map((s) => `${s.percent}%${s.afterMs === 0 ? "" : ` after ${s.afterMs / HOUR} h`}`).join(", ")}. ` +
      "Hubs on Update speed Steady take builds that have been out 2 days. The desktop app takes each build as soon as it is published.",
    "",
    "Install: curl -fsSL https://fleetd.sh | sh",
  ];
  for (const b of r.builds.slice(0, 15)) {
    const state =
      b.pulledAt !== undefined
        ? "pulled"
        : b.haltedAt !== undefined
          ? "halted"
          : b.passedAt === undefined
            ? b.hubPassedAt === undefined
              ? "in the first ring's self-check"
              : "waiting on the cloud"
            : b.urgentAt !== undefined
              ? "sent to everyone at once"
              : `${percentAt(b, now)}% of hubs`;
    lines.push("", `### ${heading(b)} (${state})`, "");
    const notes = b.notes ?? [];
    for (const n of notes.slice(0, 30)) lines.push(`- ${n}`);
    if (notes.length > 30) lines.push(`- and ${notes.length - 30} more`);
    if (notes.length === 0) lines.push("- No merged changes listed.");
    if (b.cloud?.startsWith("skipped") === true) lines.push(`- The cloud check was ${b.cloud}.`);
    if (b.appPulledAt !== undefined) lines.push("- Its desktop app was pulled: apps on it went back to the app before.");
  }
  return lines.join("\n");
}

// ---- The edge release, through gh ----

/** Tries of one gh call whose failure may well pass a moment later; the waits between them double from GH_RETRY_MS. */
const GH_TRIES = 5;
const GH_RETRY_MS = Number(process.env.ROLLOUT_GH_RETRY_MS ?? 5000);
/** One try's longest: a call GitHub never answers is a failure to try again, not a hung ticker or publish. The largest
 * file, the phone's updates (110 MB), takes seconds. As net.sh's, whose GH_CUTS tries of such a call these are too. */
export const GH_TRY_MS = Number(process.env.NET_TRY ?? 45) * 1000;
const GH_CUTS = 3;
/** gh's words when it never got GitHub's answer. */
const NETWORK = /connection reset|connection refused|no such host|i\/o timeout|tls handshake timeout|unexpected eof|network is unreachable|ETIMEDOUT/i;

/** Whether a failed gh call may well pass a moment later: GitHub's 5xx, its rate limit, or no answer at all. */
export const ghTransient = (stderr: string) => transient(httpStatus(stderr), stderr) || NETWORK.test(stderr);

/** Run up to `limit` async tasks concurrently, preserving result order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const GH_CONCURRENCY = 6;
const SERVED_MARKER = "mobile-updates-served.txt";

/**
 * How long to wait before a failed gh call's next try, saying so; undefined when it ends there. It is tried again
 * (GH_TRIES at most, about 75 s of waits) while it fails on GitHub rather than on what it asked: on Nov 25 an edit of
 * edge's notes got HTTP 500 twice through an incident. Any other failure ends at once, but for a call that was cut off
 * unanswered (`cuts` tries of it so far): GitHub may have done it, or be doing it still, so what the next try finds
 * (a file landing under the same name) is no answer yet either. That one is tried again at once, GH_CUTS tries in all.
 */
function nextTry(args: string[], attempt: number, cuts: number, stderr: string): number | undefined {
  if (attempt >= (cuts > 0 ? GH_CUTS : GH_TRIES) || (cuts === 0 && !ghTransient(stderr))) return undefined;
  const wait = cuts > 0 ? 0 : GH_RETRY_MS * 2 ** (attempt - 1);
  console.log(`::warning::gh ${args.slice(0, 2).join(" ")} failed (try ${attempt} of ${cuts > 0 ? GH_CUTS : GH_TRIES}), retrying in ${wait / 1000} s: ${stderr.trim()}`);
  return wait;
}

function runGh(args: string[], input?: string): { status: number; stdout: string; stderr: string; transient: boolean } {
  if (DRY && args[0] === "release" && ["upload", "edit", "delete-asset", "create", "delete"].includes(args[1] ?? "")) {
    console.log(`dry run, not done: gh ${args.slice(0, 4).map((a) => (a.startsWith("/") ? basename(a) : a.length > 60 ? `${a.slice(0, 60)}…` : a)).join(" ")}`);
    return { status: 0, stdout: "", stderr: "", transient: false };
  }
  for (let attempt = 1, cuts = 0; ; attempt++) {
    const r = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 << 20, timeout: GH_TRY_MS });
    const stderr = r.error ? `${r.stderr ?? ""}${String(r.error)}` : (r.stderr ?? "");
    if (r.status === 0) return { status: 0, stdout: r.stdout, stderr, transient: false };
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") cuts++;
    const wait = nextTry(args, attempt, cuts, stderr);
    if (wait === undefined) return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr, transient: ghTransient(stderr) };
    Bun.sleepSync(wait);
  }
}

/** `runGh`, beside others. */
async function runGhAsync(args: string[]): Promise<{ status: number; stdout: string; stderr: string; transient: boolean }> {
  if (DRY && args[0] === "release" && ["upload", "edit", "delete-asset", "create", "delete"].includes(args[1] ?? "")) {
    console.log(`dry run, not done: gh ${args.slice(0, 4).map((a) => (a.startsWith("/") ? basename(a) : a.length > 60 ? `${a.slice(0, 60)}…` : a)).join(" ")}`);
    return { status: 0, stdout: "", stderr: "", transient: false };
  }
  for (let attempt = 1, cuts = 0; ; attempt++) {
    const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, GH_TRY_MS);
    const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    const errText = timedOut ? `${stderr}ETIMEDOUT` : stderr;
    if (status === 0 && !timedOut) return { status: 0, stdout, stderr: errText, transient: false };
    if (timedOut) cuts++;
    const wait = nextTry(args, attempt, cuts, errText);
    if (wait === undefined) return { status: status || 1, stdout, stderr: errText, transient: ghTransient(errText) };
    await Bun.sleep(wait);
  }
}

const REPLACE = join(import.meta.dir, "replace.sh");
/** What a failed replace.sh does next, as for a gh call: waits that long and tries again, or throws. One GitHub never
 * answered ends there: replace.sh tried that often enough itself. */
function replaceAgain(tag: string, paths: string[], attempt: number, status: number | null, stderr: string): number {
  const wait = nextTry(["replace.sh", tag], attempt, 0, stderr);
  if (wait === undefined) throw new Error(`replace.sh ${tag} ${paths.map((p) => basename(p)).join(" ")}: ${stderr.trim() || `exited ${status}`}`);
  return wait;
}
const dryReplace = (tag: string, paths: string[]) => console.log(`dry run, not done: replace ${tag} ${paths.map((p) => basename(p)).join(" ")}`);

/** Puts files on a release (replace.sh): whoever reads one gets the old or the new one, whole. */
function replace(tag: string, ...paths: string[]): void {
  if (DRY) return dryReplace(tag, paths);
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(REPLACE, [tag, ...paths], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
    if (r.status === 0) return;
    Bun.sleepSync(replaceAgain(tag, paths, attempt, r.status, r.stderr ?? String(r.error)));
  }
}

/** Puts `path` on a release in place of `read`, the file it was made from (an empty one: there was none); false, with
 * nothing changed, when another run's is there by now (replace.sh --over). */
function replaceRead(tag: string, path: string, read: string): boolean {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(REPLACE, ["--over", read, tag, path], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
    if (r.status === 0) return true;
    if (r.status === 3) return false;
    Bun.sleepSync(replaceAgain(tag, [path], attempt, r.status, r.stderr ?? String(r.error)));
  }
}

/** `replace`, beside others. */
async function replaceAsync(tag: string, ...paths: string[]): Promise<void> {
  if (DRY) return dryReplace(tag, paths);
  for (let attempt = 1; ; attempt++) {
    const proc = Bun.spawn([REPLACE, tag, ...paths], { stdout: "ignore", stderr: "pipe" });
    const [stderr, status] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (status === 0) return;
    await Bun.sleep(replaceAgain(tag, paths, attempt, status, stderr));
  }
}

function gh(args: string[], input?: string): string {
  const r = runGh(args, input);
  if (r.status !== 0) throw new Error(`gh ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

async function ghAsync(args: string[]): Promise<string> {
  const r = await runGhAsync(args);
  if (r.status !== 0) throw new Error(`gh ${args.join(" ")}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** The file each value read from edge came in: what a write made from that value may replace, and nothing else. */
const readFrom = new WeakMap<object, string>();

function parseDownloadedJson<T>(name: string, dir: string, r: { status: number | null; stderr: string }, parse: (text: string) => T, none: T): T {
  if (r.status !== 0 || !existsSync(join(dir, name))) {
    if (/no assets match|not found/i.test(r.stderr)) return none;
    throw new Error(`couldn't read ${name}: ${r.stderr.trim()}`);
  }
  const value = parse(readFileSync(join(dir, name), "utf8"));
  if (typeof value === "object" && value !== null) readFrom.set(value, join(dir, name));
  return value;
}

/** A JSON file on the edge release (`none` while there is none). */
function readJson<T>(name: string, parse: (text: string) => T, none: T): T {
  const dry = dryWritten.get(name);
  if (dry !== undefined) return parse(dry);
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
  return parseDownloadedJson(name, dir, runGh(["release", "download", TAG, "-p", name, "-D", dir, "--clobber"]), parse, none);
}

async function readJsonAsync<T>(name: string, parse: (text: string) => T, none: T): Promise<T> {
  const dry = dryWritten.get(name);
  if (dry !== undefined) return parse(dry);
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
  return parseDownloadedJson(name, dir, await runGhAsync(["release", "download", TAG, "-p", name, "-D", dir, "--clobber"]), parse, none);
}

const ROLLOUT_SIGNED = "rollout.signed";
/** The updates key, for sign.sh alone: nothing else this run starts (gh, tar, the phone's upload) gets it. */
const KEY = process.env.UPDATES_PRIVATE_KEY_PEM ?? "";
if (import.meta.main) delete process.env.UPDATES_PRIVATE_KEY_PEM;
/** This run signs what it writes: sign.sh stops a write of fleetd's own repo without the key, and a fork's goes unsigned. */
const SIGNS = !DRY && KEY !== "";

/** Puts `value` up as `name`, made from what this run read (`readFrom`); false, with nothing changed, when another run
 * wrote since. The rollout's one true copy is rollout.signed, once there is one: a write that crossed is told there. */
function writeJson(name: string, value: object): boolean {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
  const path = join(dir, name);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (DRY) {
    dryWritten.set(name, text);
    console.log(`dry run, not written: ${name}`);
    return true;
  }
  writeFileSync(path, text);
  const read = readFrom.get(value);
  const put = (file: string) => (read === undefined || basename(read) === basename(file) ? replaceRead(TAG, file, read ?? "/dev/null") : (replace(TAG, file), true));
  // The signed file first: a machine that reads between the two finds the newer rollout signed, never an unsigned one.
  if (name === "rollout.json") {
    const signed = join(dir, ROLLOUT_SIGNED);
    const made = spawnSync(join(import.meta.dir, "sign.sh"), ["rollout", path, signed], { stdio: "inherit", env: { ...process.env, UPDATES_PRIVATE_KEY_PEM: KEY } });
    if (made.status !== 0) throw new Error(`sign.sh rollout: exited ${made.status ?? made.signal}`);
    if (existsSync(signed) && !put(signed)) return false;
  }
  return put(path);
}

/** What a downloaded rollout.signed holds, once sign.sh's check took it; undefined when edge has none yet. One that
 * doesn't check stops the run: nothing is signed in its place. */
function signedRollout(dir: string, got: { status: number | null; stderr: string }): Rollout | undefined {
  const file = join(dir, ROLLOUT_SIGNED);
  if (got.status !== 0 || !existsSync(file)) {
    if (/no assets match|not found/i.test(got.stderr)) return undefined;
    throw new Error(`couldn't read ${ROLLOUT_SIGNED}: ${got.stderr.trim()}`);
  }
  const json = join(dir, "signed.json");
  const checked = spawnSync(join(import.meta.dir, "sign.sh"), ["verify", "rollout", file, json], { stdio: ["ignore", "inherit", "inherit"] });
  if (checked.status !== 0) throw new Error(`edge's ${ROLLOUT_SIGNED} doesn't check against fleetd's release certificates: it is not read, and nothing is written from it`);
  const rollout = parseRollout(readFileSync(json, "utf8"));
  readFrom.set(rollout, file);
  return rollout;
}

/** Edge's two files both hold `r`: rollout.signed, checked, and the rollout.json beside it. */
function bothHold(r: Rollout): boolean {
  if (!SIGNS) return true;
  const want = JSON.stringify(r);
  const signed = readSigned();
  if (signed === undefined || JSON.stringify(signed) !== want) return false;
  try {
    return JSON.stringify(readJson("rollout.json", parseRollout, { builds: [] })) === want;
  } catch {
    return false;
  }
}

/** How long a write waits before it reads back what it wrote: 3 s, or ROLLOUT_SETTLE_MS (a test's stand-in `gh` sets it
 * lower). A value that isn't a whole number of milliseconds stops the script before any write rather than drop the wait. */
export function settleMs(raw: string | undefined): number {
  if (raw === undefined) return 3000;
  const ms = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(ms) || ms < 0) throw new Error(`ROLLOUT_SETTLE_MS is ${JSON.stringify(raw)}, not a whole number of milliseconds`);
  return ms;
}
const SETTLE_MS = settleMs(process.env.ROLLOUT_SETTLE_MS);

/** The one way anything here changes a JSON file on the edge release: applies `change` to what is there and writes it,
 * only over the very file it read, until a read back holds it (`holds`); what it wrote. A write another run's crossed
 * starts over from what that one wrote, so nothing of it is lost, whatever `change` took; after WRITE_TRIES it
 * throws rather than write over it. */
const WRITE_TRIES = 5;
function updateJson<T extends object>(read: () => T, name: string, change: (r: T) => boolean, holds: (r: T) => boolean, initial?: T): T {
  for (let attempt = 1; ; attempt++) {
    const r = attempt === 1 && initial !== undefined ? initial : read();
    if (!change(r)) return r;
    const written = writeJson(name, r);
    // Another run's rollout.json, the copy beside the signed file, may still land within seconds of this one's.
    if (!DRY) Bun.sleepSync(SETTLE_MS);
    if (written) {
      const back = read();
      if (holds(back)) return back;
    }
    if (attempt >= WRITE_TRIES) throw new Error(`another write kept crossing this one, ${WRITE_TRIES} times: ${name} doesn't hold this change; run it again`);
    console.log("another write crossed this one; trying again");
  }
}

function readSigned(): Rollout | undefined {
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
  return signedRollout(dir, runGh(["release", "download", TAG, "-p", ROLLOUT_SIGNED, "-D", dir, "--clobber"]));
}
/** fleetd's own repo, as sign.sh tells it: every rollout it holds is signed. */
const OWN = process.env.GITHUB_REPOSITORY === "unlaboredlabs/fleetd";
/** How often a run of fleetd's own repo looks again for a rollout.signed that isn't there, SETTLE_MS apart: another
 * run's write has it off the release for a moment (between the two names replace.sh changes). */
const SIGNED_TRIES = 3;
/** Edge's rollout while it has no rollout.signed: a fork's rollout.json, or nothing listed where there is none. In
 * fleetd's own repo a rollout.json is never read in its place, so nothing but what an earlier run signed is signed
 * again: the run waits for the signed file, has the last one put back where a killed write left it under its old name
 * (replace.sh; not in a dry run), and stops when there is none. */
function unsigned(): Rollout {
  const plain = readJson<Rollout | undefined>("rollout.json", parseRollout, undefined);
  if (plain === undefined || !OWN || dryWritten.has("rollout.json")) return plain ?? { builds: [] };
  for (let n = 0; n < SIGNED_TRIES; n++) {
    Bun.sleepSync(SETTLE_MS);
    const signed = readSigned();
    if (signed !== undefined) return signed;
  }
  if (!DRY) {
    const mended = spawnSync(REPLACE, ["--mend", TAG], { encoding: "utf8" });
    console.log(`${mended.stdout}${mended.stderr}`.trim());
    const signed = readSigned();
    if (signed !== undefined) return signed;
  }
  throw new Error(`edge has a rollout.json and no ${ROLLOUT_SIGNED}: an unsigned rollout is not read, and nothing is written from it`);
}
/** Edge's rollout: what its rollout.signed holds, checked, so a run signs only what an earlier one signed, changed by
 * its own rules. Without one, `unsigned` says what is read. */
const readRollout = (): Rollout => (dryWritten.has("rollout.json") ? undefined : readSigned()) ?? unsigned();
async function readRolloutAsync(): Promise<Rollout> {
  if (!dryWritten.has("rollout.json")) {
    const dir = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
    const signed = signedRollout(dir, await runGhAsync(["release", "download", TAG, "-p", ROLLOUT_SIGNED, "-D", dir, "--clobber"]));
    if (signed !== undefined) return signed;
  }
  return unsigned();
}
/** Edge's rollout as it is now, when its two files don't both hold it: what rollout.signed holds, checked, or a
 * fork's rollout.json's builds while it has no signed file yet. Undefined when both hold the same, or nothing is
 * listed. */
function apart(): Rollout | undefined {
  if (!SIGNS) return undefined;
  const signed = readSigned();
  if (signed === undefined) {
    const plain = unsigned();
    return plain.builds.length > 0 ? plain : undefined;
  }
  try {
    if (JSON.stringify(readJson("rollout.json", parseRollout, { builds: [] })) === JSON.stringify(signed)) return undefined;
  } catch {
    // A rollout.json that doesn't read is one that doesn't hold it.
  }
  return signed;
}
/** A changed rollout goes up under a higher serial than any before it: the time, so one made anew never goes lower.
 * With nothing to change, edge's two files are still written again when they don't both hold its rollout (a write cut
 * short or crossed, a rollout.json that isn't the signed one, a fork's first signed file): from what edge holds at that moment
 * (apart), never from what this run read earlier, so a build or a flag another run wrote meanwhile stays. */
const update = (change: (r: Rollout) => boolean, holds: (r: Rollout) => boolean): Rollout =>
  updateJson(
    readRollout,
    "rollout.json",
    (r) => {
      if (!change(r)) {
        const now = apart();
        if (now === undefined) return false;
        for (const key of Object.keys(r)) delete (r as Record<string, unknown>)[key];
        Object.assign(r, now);
        readFrom.set(r, readFrom.get(now)!);
      }
      r.serial = Math.max(Date.now(), (r.serial ?? 0) + 1);
      return true;
    },
    (back) => holds(back) && bothHold(back),
  );
const readPhone = (): PhoneRollout => readJson("phone.json", parsePhoneRollout, { updates: [] });
const readPhoneAsync = (): Promise<PhoneRollout> => readJsonAsync("phone.json", parsePhoneRollout, { updates: [] });
const updatePhone = (change: (r: PhoneRollout) => boolean, holds: (r: PhoneRollout) => boolean, initial?: PhoneRollout): PhoneRollout =>
  updateJson(readPhone, "phone.json", change, holds, initial);

/** A release's file names; none when it doesn't exist (any more). GitHub failing isn't "none": it throws. */
function assets(tag: string): string[] {
  const r = runGh(["release", "view", tag, "--json", "assets", "-q", ".assets[].name"]);
  if (r.status !== 0 && r.transient) throw new Error(`gh release view ${tag}: ${r.stderr.trim()}`);
  return r.status === 0 ? r.stdout.split("\n").filter((n) => n !== "") : [];
}

async function assetsAsync(tag: string): Promise<string[]> {
  const r = await runGhAsync(["release", "view", tag, "--json", "assets", "-q", ".assets[].name"]);
  if (r.status !== 0 && r.transient) throw new Error(`gh release view ${tag}: ${r.stderr.trim()}`);
  return r.status === 0 ? r.stdout.split("\n").filter((n) => n !== "") : [];
}

function download(tag: string, name: string, dir: string): string {
  gh(["release", "download", tag, "-p", name, "-D", dir, "--clobber"]);
  return join(dir, name);
}

async function downloadAsync(tag: string, name: string, dir: string): Promise<string> {
  await ghAsync(["release", "download", tag, "-p", name, "-D", dir, "--clobber"]);
  return join(dir, name);
}

const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8" });
let unshallowed = false;
function ensureCommit(commit: string): void {
  if (git(["cat-file", "-e", `${commit}^{commit}`]).status === 0) return;
  git(["fetch", "-q", "--no-tags", "origin", commit]);
  if (git(["cat-file", "-e", `${commit}^{commit}`]).status === 0) return;
  if (!unshallowed && git(["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true") {
    unshallowed = true;
    git(["fetch", "-q", "--no-tags", "--unshallow", "origin"]);
  }
}
const contains = (a: string, b: string) => {
  if (a === b) return true;
  if (git(["merge-base", "--is-ancestor", a, b]).status === 0) return true;
  if (!unshallowed && git(["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true") {
    unshallowed = true;
    git(["fetch", "-q", "--no-tags", "--unshallow", "origin"]);
    return git(["merge-base", "--is-ancestor", a, b]).status === 0;
  }
  return false;
};
const dateOf = (commit: string) => {
  ensureCommit(commit);
  const r = git(["show", "-s", "--format=%ct", commit]);
  return r.status === 0 ? Number(r.stdout.trim()) * 1000 : undefined;
};

/** The cloud's per-update totals of its teams' phone error reports; none when it doesn't serve them (yet) or fails. */
async function readCloudErrors(): Promise<CloudErrors> {
  try {
    const answer = await fetch(CLOUD_PHONE_ERRORS_URL, { signal: AbortSignal.timeout(15_000) });
    if (!answer.ok) return { updates: [] };
    const v = (await answer.json()) as Partial<CloudErrors>;
    const ok = (u: CloudErrors["updates"][number]) =>
      typeof u?.id === "string" && [u.firstAt, u.fatal, u.caught].every((n) => typeof n === "number" && Number.isFinite(n));
    return { updates: Array.isArray(v.updates) ? v.updates.filter(ok) : [] };
  } catch {
    return { updates: [] };
  }
}

async function readCloud(): Promise<Cloud> {
  try {
    const answer = await fetch(CLOUD_URL, { signal: AbortSignal.timeout(15_000) });
    if (answer.status === 404) return { kind: "silent", why: "doesn't say which fleetd it runs" };
    if (!answer.ok) return { kind: "unsettled" };
    const v = (await answer.json()) as { fleetd?: unknown; settled?: unknown };
    if (v.settled !== true) return { kind: "unsettled" };
    if (typeof v.fleetd !== "string" || !/^[0-9a-f]{40}$/.test(v.fleetd)) return { kind: "silent", why: "doesn't say which fleetd it runs" };
    // A commit this checkout doesn't have can't be compared: fetch it, else treat it as unknown.
    if (git(["cat-file", "-e", `${v.fleetd}^{commit}`]).status !== 0) git(["fetch", "-q", "origin", v.fleetd]);
    return { kind: "runs", fleetd: v.fleetd };
  } catch {
    return { kind: "unsettled" };
  }
}

// ---- Commands ----

/**
 * The desktop app's stage feeds on edge, every one of them always there: an app reads its stage's feed and, from
 * before it fell back to latest by itself (2026.11.23.1), fails on a missing one. Each is the feed of the newest build
 * that reached its stage (`stageSources`), else edge's own latest-*.yml as it stands. `edge` is edge's file names.
 */
async function writeFeeds(r: Rollout, now: number, work: string, filesOf: (build: string) => string[], edge: Set<string>): Promise<void> {
  type Plan = { platform: (typeof PLATFORMS)[number]; feed: string; from: string | undefined; own: string; target: string };
  const plans: Plan[] = [];
  for (const platform of PLATFORMS) {
    const own = `latest-${platform}.yml`;
    for (const { feed, from } of stageSources(r, now, (build) => filesOf(build).includes(own))) {
      if (from === undefined && (feed === "latest" || !edge.has(own))) continue;
      plans.push({ platform, feed, from, own, target: `${feed}-${platform}.yml` });
    }
  }
  if (plans.length === 0) return;

  // Deduplicate source downloads, existing edge targets, and the nightly asset list so all reads run in parallel.
  const sourceKeys = new Map<string, { tag: string; name: string; dir: string }>();
  const edgeTargets = new Set<string>();
  let needNightly = false;
  for (const p of plans) {
    if (p.from !== undefined) {
      const k = `${p.from}/${p.own}`;
      if (!sourceKeys.has(k)) sourceKeys.set(k, { tag: releaseOf(p.from), name: p.own, dir: join(work, p.from) });
      if (p.feed === "latest") needNightly = true;
    } else {
      const k = `edge/${p.own}`;
      if (!sourceKeys.has(k)) sourceKeys.set(k, { tag: TAG, name: p.own, dir: join(work, "edge-latest") });
    }
    if (edge.has(p.target)) edgeTargets.add(p.target);
  }

  const sourceTexts = new Map<string, string>();
  const edgeHeld = new Map<string, string>();
  const readTasks: (() => Promise<void>)[] = [];
  for (const [k, s] of sourceKeys) {
    readTasks.push(async () => {
      sourceTexts.set(k, readFileSync(await downloadAsync(s.tag, s.name, s.dir), "utf8"));
    });
  }
  for (const target of edgeTargets) {
    readTasks.push(async () => {
      edgeHeld.set(target, readFileSync(await downloadAsync(TAG, target, join(work, "edge")), "utf8"));
    });
  }
  let nightlySet = new Set<string>();
  if (needNightly) {
    readTasks.push(async () => {
      nightlySet = new Set(await assetsAsync("nightly"));
    });
  }
  await mapLimit(readTasks, GH_CONCURRENCY, (fn) => fn());

  // Apps from before Edge's rename read the nightly copy (publish.sh): only a build that reached everyone, under
  // the nightly-named version they compare.
  const nightlyPlans = plans.filter((p) => p.feed === "latest" && p.from !== undefined);
  const nightlyHeld = new Map<string, string>();
  await mapLimit(
    nightlyPlans.filter((p) => nightlySet.has(p.target)),
    GH_CONCURRENCY,
    async (p) => {
      nightlyHeld.set(p.target, readFileSync(await downloadAsync("nightly", p.target, join(work, "nightly")), "utf8"));
    },
  );

  const uploads: { tag: string; path: string; log: string; onDone?: () => void }[] = [];
  for (const p of plans) {
    const text =
      p.from !== undefined
        ? absolute(sourceTexts.get(`${p.from}/${p.own}`)!, p.from)
        : sourceTexts.get(`edge/${p.own}`)!;
    if (edgeHeld.get(p.target) !== text) {
      const out = join(work, p.target);
      writeFileSync(out, text);
      uploads.push({
        tag: TAG,
        path: out,
        log: `${p.target}: ${p.from ?? "edge's latest"}`,
        onDone: () => edge.add(p.target),
      });
    }
    if (p.feed === "latest" && p.from !== undefined) {
      const old = nightlyFeed(text);
      if ((nightlyHeld.get(p.target) ?? "") !== old) {
        const out = join(work, "nightly-out", p.target);
        mkdirSync(join(work, "nightly-out"), { recursive: true });
        writeFileSync(out, old);
        uploads.push({ tag: "nightly", path: out, log: `nightly ${p.target}: ${p.from}` });
      }
    }
  }
  await mapLimit([TAG, "nightly"], GH_CONCURRENCY, async (tag) => {
    const mine = uploads.filter((u) => u.tag === tag);
    if (mine.length === 0) return;
    await replaceAsync(tag, ...mine.map((u) => u.path));
    for (const u of mine) {
      u.onDone?.();
      console.log(u.log);
    }
  });
}

/** Pre-fetch the asset lists of the newest candidate builds that could serve desktop feeds, in parallel. */
async function prefetchFeedAssets(r: Rollout, files: Map<string, string[]>): Promise<void> {
  const candidates: string[] = [];
  for (const b of r.builds) {
    if (b.haltedAt !== undefined || b.pulledAt !== undefined || b.appPulledAt !== undefined) continue;
    if (!files.has(b.build)) candidates.push(b.build);
    if (b.appVersion !== undefined || candidates.length >= 4) break;
  }
  await mapLimit(candidates, GH_CONCURRENCY, async (build) => {
    files.set(build, await assetsAsync(releaseOf(build)));
  });
}

/**
 * The commits of a build's own range (those since the build listed before it) that changed the app (changes.json's
 * `areas`), full: the renderer hot updates of the range went out from them (desktop-renderer.yml), each under a
 * version whose metadata ends in its commit (`+day.commit`) but whose number and day can differ from the build's own
 * app's, and several can go out in one range. The app matches a hot update to the builds that hold its commit
 * (app/desktop/src/main/update-stage.ts `pulled`), so a pull of the build, or an app-pull of any build carrying its
 * app, pulls every page of its range.
 */
export function appCommits(changes: { commit: string; areas?: string[] }[]): string[] {
  return changes.filter((c) => c.areas === undefined || c.areas.includes("app")).map((c) => c.commit);
}

async function add(): Promise<void> {
  const build = process.env.BUILD ?? "";
  const version = process.env.VERSION ?? "";
  const commit = process.env.RELEASE_SHA ?? "";
  if (!BUILD_NUMBER.test(build) || version === "" || commit === "") throw new Error("add needs BUILD, VERSION and RELEASE_SHA");
  const release = JSON.parse(readFileSync("release.json", "utf8")) as { sha256?: Record<string, string>; appVersion?: string };
  const sha256 = Object.fromEntries(Object.entries(release.sha256 ?? {}).filter(([name]) => CLI.test(name)));
  const appSha256 = Object.fromEntries(Object.entries(release.sha256 ?? {}).filter(([name]) => LINUX_APP.test(name)));
  if (Object.keys(sha256).length === 0) {
    console.log("this build has no pinned CLI builds; rollout.json stays as it is");
    return;
  }
  const changes = existsSync("changes.json") ? ((JSON.parse(readFileSync("changes.json", "utf8")) as { changes?: { commit: string; subject: string; areas?: string[] }[] }).changes ?? []) : [];
  const now = Date.now();
  const r = update(
    (r) => {
      // Listed already: this publish run again, or another build that got its number, which must never pass quietly.
      const listed = r.builds.find((b) => b.build === build);
      if (listed !== undefined && listed.commit !== commit) throw new Error(`${build} is already listed as ${listed.commit}'s build, not ${commit}'s`);
      if (listed !== undefined) return false;
      // publish.sh gives way to a newer build before it comes here. The list has its newest build first, for good.
      const newer = r.builds.find((b) => !DAY_NUMBERED_BUILD.test(b.build) && versionCmp(b.build, build) === 1);
      if (newer !== undefined) throw new Error(`${newer.build} is listed, which is newer than ${build}: an older build is never listed after it`);
      const since = r.builds[0]?.commit;
      const fresh: { commit: string; subject: string; areas?: string[] }[] = [];
      for (const c of changes) {
        if (c.commit === since) break;
        fresh.push(c);
      }
      const app = appCommits(fresh);
      const entry: RolloutBuild = {
        build,
        version,
        commit,
        publishedAt: iso(now),
        sha256,
        ...(release.appVersion !== undefined ? { appVersion: release.appVersion } : {}),
        ...(Object.keys(appSha256).length > 0 ? { appSha256 } : {}),
        notes: plainNotes(fresh.map((c) => c.subject)).slice(0, 100),
        ...(app.length > 0 ? { appCommits: app } : {}),
      };
      r.builds = [entry, ...r.builds];
      return true;
    },
    (r) => r.builds.some((b) => b.build === build),
  );
  const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
  const files = new Map<string, string[]>();
  const filesOf = (b: string) => {
    if (!files.has(b)) files.set(b, assets(releaseOf(b)));
    return files.get(b)!;
  };
  const mine = r.builds.find((b) => b.build === build);
  const notes = (mine?.notes ?? []).map((n) => `- ${n}`).join("\n") || "- No merged changes listed.";
  const [edgeList] = await Promise.all([
    assetsAsync(TAG),
    prefetchFeedAssets(r, files),
    ghAsync(["release", "edit", TAG, "--notes", releaseNotes(r, now)]),
    ghAsync(["release", "edit", releaseOf(build), "--notes", `fleetd ${mine === undefined ? build : heading(mine)}, built from main at ${commit}.\n\n### What's new\n\n${notes}`]),
  ]);
  // Every stage feed there from the first build on (`writeFeeds`).
  await writeFeeds(r, now, work, filesOf, new Set(edgeList));
  console.log(`rollout.json: added ${build}; ${r.builds.length} builds listed`);
}

/** How long after its pass a build reaches everyone. */
const LAST_STAGE_MS = STAGES[STAGES.length - 1]!.afterMs;

function flag(kind: "halt" | "pull" | "app-pull" | "resume" | "pass" | "urgent", build: string): Rollout {
  const at = Date.now();
  const now = iso(at);
  const r = update(
    (r) => {
      const b = r.builds.find((b) => b.build === build);
      if (!b) throw new Error(`${build} isn't in rollout.json (builds listed: ${r.builds.map((b) => b.build).join(", ") || "none"})`);
      if (kind === "halt") {
        if (b.haltedAt !== undefined) return false;
        b.haltedAt = now;
        b.wasHalted = true;
      } else if (kind === "pull") {
        if (b.pulledAt !== undefined) return false;
        b.pulledAt = now;
        b.wasHalted = true;
      } else if (kind === "app-pull") {
        // Hubs never read it, so Update speed Steady's never-halted rule stays as it is.
        if (b.appPulledAt !== undefined) return false;
        b.appPulledAt = now;
      } else if (kind === "pass") {
        if (b.hubPassedAt !== undefined) return false;
        b.hubPassedAt = now;
      } else if (kind === "urgent") {
        if (b.haltedAt !== undefined || b.pulledAt !== undefined) throw new Error(`${build} is ${b.pulledAt !== undefined ? "pulled" : "halted"}: resume it first, or send the fix in a newer build`);
        if (b.urgentAt !== undefined) return false;
        b.urgentAt = now;
        // Every hub reads its share from passedAt alone (fleetd/src/update/rollout.ts percentAt), those from before
        // urgentAt too: set back past the last stage, it is everyone's now.
        if (b.passedAt === undefined) b.cloud = "skipped: sent to everyone at once, as an urgent fix";
        b.passedAt = iso(at - LAST_STAGE_MS);
      } else {
        if (b.haltedAt === undefined && b.pulledAt === undefined && b.appPulledAt === undefined) return false;
        delete b.haltedAt;
        delete b.pulledAt;
        delete b.appPulledAt;
      }
      return true;
    },
    (r) => {
      const b = r.builds.find((b) => b.build === build);
      if (!b) return false;
      if (kind === "halt") return b.haltedAt !== undefined;
      if (kind === "pull") return b.pulledAt !== undefined;
      if (kind === "app-pull") return b.appPulledAt !== undefined;
      if (kind === "pass") return b.hubPassedAt !== undefined;
      if (kind === "urgent") return b.urgentAt !== undefined;
      return b.haltedAt === undefined && b.pulledAt === undefined && b.appPulledAt === undefined;
    },
  );
  const words = {
    resume: "resumed",
    pass: "passed the first ring's self-check",
    halt: "halted",
    pull: "pulled",
    "app-pull": "its desktop app pulled",
    urgent: "sent to everyone at once",
  } as const;
  console.log(`${build}: ${words[kind]}`);
  return r;
}

// ---- The phone's over-the-air updates (phone-rollout.ts) ----

const tar = (args: string[], env?: NodeJS.ProcessEnv) => {
  const r = spawnSync("tar", args, { encoding: "utf8", ...(env ? { env } : {}) });
  if (r.status !== 0) throw new Error(`tar ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};

async function tarAsync(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const proc = Bun.spawn(["tar", ...args], { stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (status !== 0) throw new Error(`tar ${args.join(" ")}: ${stderr.trim()}`);
  return stdout;
}

/**
 * Publishes what each stage serves (`served`) to R2 (site/mobile-updates.mjs) and edge's mobile-updates.tar.gz when it
 * changed, from the updates' packages. Uploads to R2 before updating mobile-updates.tar.gz so a failed R2 upload is
 * retried on the next tick. A tiny SERVED_MARKER asset beside mobile-updates.tar.gz lets ticks verify nothing changed
 * without downloading the ~90 MB tarball; if absent, falls back to reading ./served.txt from mobile-updates.tar.gz.
 * With nothing listed it leaves what edge holds.
 */
async function servePhone(
  p: PhoneRollout,
  now: number,
  work: string,
  edge: Set<string>,
  localPackages?: ReadonlyMap<string, string>,
): Promise<void> {
  const s = served(p, now);
  if (s.length === 0) return;
  const text = servedText(s);
  const livePromise = fetch(`https://media.unlabored.net/updates/${TAG}/served.txt`, { cache: "no-store", signal: AbortSignal.timeout(10_000) })
    .then((r) => (r.ok ? r.text() : undefined))
    .catch(() => undefined);
  let heldText: string | undefined;
  if (edge.has(SERVED_MARKER)) {
    heldText = readFileSync(await downloadAsync(TAG, SERVED_MARKER, join(work, "phone-held")), "utf8");
  } else if (edge.has("mobile-updates.tar.gz")) {
    const held = spawnSync("tar", ["-xzOf", await downloadAsync(TAG, "mobile-updates.tar.gz", join(work, "phone-held")), "./served.txt"], { encoding: "utf8" });
    if (held.status === 0) heldText = held.stdout;
  }
  if (heldText === text && (await livePromise) === text) return;
  const out = join(work, "phone-served");
  const dir = (id: string) => join(work, "phone-packages", id);
  const uniqueIds = [...new Set(s.map((x) => x.from))];
  await mapLimit(uniqueIds, GH_CONCURRENCY, async (id) => {
    mkdirSync(dir(id), { recursive: true });
    const pkg = localPackages?.get(id) ?? (await downloadAsync(TAG, packageOf(id), join(work, "phone-download", id)));
    await tarAsync(["-xzf", pkg, "-C", dir(id)]);
  });
  writeServed(s, dir, out);
  if (DRY) {
    console.log("dry run, not done: upload edge updates to R2");
  } else {
    const up = spawnSync(process.execPath, [join(import.meta.dir, "../../site/mobile-updates.mjs"), "upload", TAG, out, "--require-r2"], { stdio: "inherit" });
    if (up.status !== 0) throw new Error(`site/mobile-updates.mjs upload ${TAG}: exited ${up.status ?? up.signal}`);
  }
  const tarball = join(work, "mobile-updates.tar.gz");
  // Fast gzip level 1: Hermes bytecode and PNG assets inside are already incompressible; cuts pack time ~5x.
  await tarAsync(["-czf", tarball, "-C", out, "."], { ...process.env, GZIP: "-1" });
  await replaceAsync(TAG, tarball);
  edge.add("mobile-updates.tar.gz");
  // Written AFTER mobile-updates.tar.gz so the marker never advances ahead of the tarball.
  const marker = join(work, SERVED_MARKER);
  writeFileSync(marker, text);
  await replaceAsync(TAG, marker);
  edge.add(SERVED_MARKER);
  console.log(`mobile-updates.tar.gz:\n${text}`);
}

/** Lists the update a package holds (mobile-release.yml's update job) and puts it on its first stage. */
async function phoneAdd(path: string): Promise<void> {
  const commit = process.env.RELEASE_SHA ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("phone-add needs RELEASE_SHA");
  const now = Date.now();
  const [updatesTxt, files, currentPhone, edgeList] = await Promise.all([
    tarAsync(["-xzOf", path, "./updates.txt"]),
    tarAsync(["-tzf", path]),
    readPhoneAsync(),
    assetsAsync(TAG),
  ]);
  const u: PhoneUpdate = updateOf(updatesTxt, commit, iso(now));
  for (const platform of PHONE_PLATFORMS) {
    const p = u.platforms[platform];
    if (p && !files.includes(`./back/${p.runtime}/${platform}`)) throw new Error(`the package has no back copy for ${platform}: a pull couldn't take phones back`);
  }
  if (currentPhone.updates.some((x) => x.id === u.id)) {
    console.log(`phone update ${u.id} is listed already: nothing new`);
    return;
  }
  // The package first: a listed update's package is always there to serve.
  const named = join(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-")), packageOf(u.id));
  try {
    linkSync(path, named);
  } catch {
    cpSync(path, named);
  }
  await replaceAsync(TAG, named);
  const r = updatePhone(
    (r) => {
      if (r.updates.some((x) => x.id === u.id)) return false;
      r.updates = [u, ...r.updates];
      return true;
    },
    (r) => r.updates.some((x) => x.id === u.id),
    currentPhone,
  );
  console.log(`phone.json: added ${u.id} (${u.commit.slice(0, 9)}), ${r.updates.length} listed`);
  const edge = new Set(edgeList);
  edge.add(packageOf(u.id));
  await servePhone(r, now, mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-")), edge, new Map([[u.id, path]]));
}

function phoneFlag(kind: "halt" | "pull" | "resume" | "urgent", id: string): void {
  const now = iso(Date.now());
  // By its iOS id or either platform's: fleetd's own workspace pulls by the id a phone reported (hub/app_errors/pull.ts).
  const find = (r: PhoneRollout) => r.updates.find((u) => u.id === id || Object.values(u.platforms).some((p) => p?.id === id));
  updatePhone(
    (r) => {
      const u = find(r);
      if (!u) throw new Error(`${id} isn't in phone.json (listed: ${r.updates.map((u) => u.id).join(", ") || "none"})`);
      if (kind === "halt") {
        if (u.haltedAt !== undefined) return false;
        u.haltedAt = now;
      } else if (kind === "pull") {
        if (u.pulledAt !== undefined) return false;
        u.pulledAt = now;
      } else if (kind === "urgent") {
        if (u.haltedAt !== undefined || u.pulledAt !== undefined) throw new Error(`${id} is ${u.pulledAt !== undefined ? "pulled" : "halted"}: resume it first, or send the fix in a newer update`);
        if (u.urgentAt !== undefined) return false;
        u.urgentAt = now;
      } else {
        if (u.haltedAt === undefined && u.pulledAt === undefined) return false;
        delete u.haltedAt;
        delete u.pulledAt;
      }
      return true;
    },
    (r) => {
      const u = find(r);
      if (!u) return false;
      if (kind === "halt") return u.haltedAt !== undefined;
      if (kind === "pull") return u.pulledAt !== undefined;
      if (kind === "urgent") return u.urgentAt !== undefined;
      return u.haltedAt === undefined && u.pulledAt === undefined;
    },
  );
  const words = { resume: "resumed", halt: "halted", pull: "pulled", urgent: "sent to everyone at once" } as const;
  console.log(`phone update ${id}: ${words[kind]}`);
}

async function tick(): Promise<{ rollout: Rollout; phone: PhoneRollout }> {
  const now = Date.now();
  // Fan out all independent read calls (cloud status, cloud phone errors, rollout.json, phone.json, edge asset list).
  const [cloud, cloudErrors, initialRollout, initialPhone, edgeList] = await Promise.all([
    readCloud(),
    readCloudErrors(),
    readRolloutAsync(),
    readPhoneAsync(),
    assetsAsync(TAG),
  ]);
  let dropped: string[] = [];
  // Whether the cloud runs a build may take main's whole history, up to a minute's fetch: that is done here, on a copy,
  // so the rollout is read anew and written within seconds.
  gate(structuredClone(initialRollout), () => cloud, now, contains, dateOf);
  const r = update(
    (r) => {
      const before = r.builds.map((b) => b.build);
      const changed = gate(r, () => cloud, now, contains, dateOf);
      r.builds = prune(r.builds, now);
      dropped = before.filter((b) => !r.builds.some((k) => k.build === b));
      return changed || dropped.length > 0;
    },
    () => true,
  );
  const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "rollout-"));
  const files = new Map<string, string[]>();
  const filesOf = (build: string) => {
    if (!files.has(build)) files.set(build, assets(releaseOf(build)));
    return files.get(build)!;
  };
  const edge = new Set(edgeList);

  // The phone's updates: pulled when the cloud's teams' reports spike (fleetd's own workspace pulls by its own phones'
  // reports itself), each stage as far as it got, and the packages no longer listed gone.
  const pulls = cloudPulls(initialPhone, cloudErrors, now);
  for (const { id, why } of pulls) {
    console.log(`phone update ${id}: ${why}`);
    phoneFlag("pull", id);
  }
  let droppedPhone: string[] = [];
  const phone = updatePhone(
    (p) => {
      const { kept, dropped } = prunePhone(p, now);
      p.updates = kept;
      droppedPhone = dropped;
      return dropped.length > 0;
    },
    () => true,
    pulls.length === 0 ? initialPhone : undefined,
  );

  // Pre-fetch candidate build asset lists for feeds + dropped builds in parallel, then run feed updates, phone serving,
  // asset pruning, and release notes edit concurrently.
  await Promise.all([
    prefetchFeedAssets(r, files),
    mapLimit(dropped, GH_CONCURRENCY, async (build) => {
      if (!files.has(build)) files.set(build, await assetsAsync(releaseOf(build)));
    }),
  ]);
  await Promise.all([
    writeFeeds(r, now, work, filesOf, edge),
    servePhone(phone, now, work, edge),
    mapLimit(droppedPhone, GH_CONCURRENCY, async (id) => {
      await runGhAsync(["release", "delete-asset", TAG, packageOf(id), "-y"]);
      console.log(`${packageOf(id)}: removed, no longer listed`);
    }),
    mapLimit(dropped, GH_CONCURRENCY, async (build) => {
      await mapLimit(filesOf(build), GH_CONCURRENCY, (name) => runGhAsync(["release", "delete-asset", releaseOf(build), name, "-y"]));
      console.log(`${releaseOf(build)}: files removed, no longer listed`);
    }),
    ghAsync(["release", "edit", TAG, "--notes", releaseNotes(r, now)]),
  ]);
  return { rollout: r, phone };
}

if (import.meta.main) {
  const [command, build] = process.argv.slice(2);
  try {
    if (command === "add") await add();
    else if (command === "tick") {
      const state = await tick();
      // With --check-moving (rollout.yml ticker), exits 0 while moving and 10 once idle, avoiding a second bun+gh round-trip.
      if (process.argv.includes("--check-moving")) {
        const now = Date.now();
        process.exit(moving(state.rollout, now) || phoneMoving(state.phone, now) ? 0 : 10);
      }
    }
    // Exits 0 while something is still moving (`moving`), 1 once nothing is.
    else if (command === "moving") {
      const [r, p] = await Promise.all([readRolloutAsync(), readPhoneAsync()]);
      const now = Date.now();
      process.exit(moving(r, now) || phoneMoving(p, now) ? 0 : 1);
    }
    else if (command === "phone-add" && build) await phoneAdd(build);
    else if ((command === "phone-halt" || command === "phone-pull" || command === "phone-resume" || command === "phone-urgent") && build) {
      phoneFlag(command.slice("phone-".length) as "halt" | "pull" | "resume" | "urgent", build);
      await tick();
    }
    else if ((command === "halt" || command === "pull" || command === "app-pull" || command === "resume" || command === "pass" || command === "urgent") && build) {
      flag(command, build);
      await tick();
    } else {
      console.error(
        "usage: rollout.ts add | tick [--check-moving] | pass <build> | halt <build> | pull <build> | app-pull <build> | resume <build> | urgent <build> | phone-add <package> | phone-halt <id> | phone-pull <id> | phone-resume <id> | phone-urgent <id>",
      );
      process.exit(2);
    }
  } catch (e) {
    console.error(`::error::${(e as Error).message}`);
    process.exit(1);
  }
}
