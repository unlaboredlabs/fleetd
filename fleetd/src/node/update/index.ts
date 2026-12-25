// `node_action` `update`: the node updates itself to the build its hub names, with
// the CLI's own pieces (src/update): a download checked against the release's checksums, the previous binary kept,
// and the watcher that restarts the node's service and puts the previous binary back if the new one doesn't come up.
// It answers before the restart; the hub sees the outcome in the version the node reconnects with, or, when the
// service manager refuses the restart, in a second answer the node still running sends (notRestarted).
//
// `fetch` comes first, while the hub fetches its own build: the node downloads the build its hub is about to run and
// keeps it, checked again against the release's checksums before it is installed.
//
// The checksums are the ones fleetd signed: a build the hub names with its checksums (the rollout's pick) is looked up
// in the release's rollout.signed, and what the hub sent only says which build; without a named build they are
// release.signed's (src/update/signed.ts).
//
// The update may name a flavour (the Rust build's `rust` was the other, until Rust's removal): one other than this
// build's is refused at the install stage, which the hub takes as final.
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { UpdateStage } from "../../shared/contracts.ts";
import { VERSION } from "../../shared/version.ts";
import { HEALTH_WAIT_SECS, readVerdict, start as startWatcher, upPath, type Plan } from "../../update/finish.ts";
import {
  baseUrl,
  checkedTo,
  cliAsset,
  errText,
  Failure,
  fileSha256,
  FLAVOUR,
  HttpFeed,
  build,
  installedExe,
  isBuild,
  replaceFile,
  replaceFileFrom,
  restore,
  runningBinary,
  retireHelper,
  signersOf,
  type Feed,
  type Flavour,
  type Sums,
} from "../../update/index.ts";
import { isHubService, services, type Service } from "../../update/service.ts";
import { versionLabel } from "../../update/version.ts";
import { buildFeed, readRollout, sumsOf as pinned } from "../../update/rollout.ts";

/** Where this node's binary and service are, and what it runs: the real ones, or a test's. `asset` is its flavour's. */
export type Place = { home: string; exe: string; services: Service[]; running: string; releaseBuild: boolean; flavour: Flavour; asset: string };

export function placeHere(home: string): Place {
  let exe: string;
  try {
    exe = installedExe();
  } catch (error) {
    throw new Failure("install", `couldn't find this node's binary: ${(error as Error).message}`);
  }
  let asset: string;
  try {
    asset = cliAsset();
  } catch (error) {
    throw new Failure("download", (error as Error).message);
  }
  return { home, exe, services: services(exe), running: VERSION, releaseBuild: VERSION !== "0.0.0", flavour: FLAVOUR, asset };
}

/** What `update` installs: this node's own asset. A flavour other than its own (from a hub that still knew the Rust
 * build) is refused for good. */
function target(update: NodeUpdate, p: Place): string {
  const flavour = update.flavour ?? p.flavour;
  if (flavour !== p.flavour) throw new Failure("install", `the workspace asked for fleetd's ${flavour} build, which releases no longer have; this node stays on ${p.flavour}`);
  return p.asset;
}

/** The node runs what `update` names. */
const runs = (update: NodeUpdate, p: Place) => update.version === p.running;

const dir = (p: Place) => join(p.home, "update");
export const planPath = (p: Place) => join(dir(p), "node-plan.json");
/** The build `fetch` kept for the update that follows. */
const fetched = (p: Place) => join(dir(p), "fleetd.next");
/** The checksums of the build `fetch` was asked for, read while the channel still offered it. */
const keptSumsPath = (p: Place) => join(dir(p), "fleetd.next.sums.json");

function keepSums(p: Place, to: string, s: Sums): void {
  try {
    mkdirSync(dir(p), { recursive: true });
    replaceFile(keptSumsPath(p), JSON.stringify({ version: to, sums: Object.fromEntries(s), ...(s.pinned ? { pinned: true } : {}) }));
  } catch (error) {
    throw new Failure("download", `couldn't keep the release's checksums: ${(error as Error).message}`);
  }
}

function keptSums(p: Place, to: string): Sums | undefined {
  try {
    const kept = JSON.parse(readFileSync(keptSumsPath(p), "utf8")) as { version: string; sums: Record<string, string>; pinned?: boolean };
    return kept.version === to ? Object.assign(new Map(Object.entries(kept.sums)), kept.pinned ? { pinned: true } : {}) : undefined;
  } catch {
    return undefined;
  }
}

/** Held while a fetch downloads: the update waits for it rather than downloading the same build alongside. */
let fetching: Promise<unknown> = Promise.resolve();
const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = fetching.catch(() => {}).then(fn);
  fetching = run;
  return run;
};

/** The checksums of the build `update` names. A build the hub named with its checksums (the rollout's pick): the ones
 * the signed rollout of the release at `edge` lists for that build, whatever the hub sent, and a build it doesn't list
 * is refused; a program that lists no signer (a fork's) takes the hub's. Else the channel's newest build's, from one
 * release.json, refusing a newest build other than `to`. */
async function sumsOf(update: NodeUpdate, feed: Feed, edge: Feed): Promise<Sums> {
  if (update.sha256 !== undefined && update.build !== undefined) {
    if (!Object.values(update.sha256).every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) {
      throw new Failure("download", "the workspace sent checksums that aren't SHA-256s");
    }
    if (signersOf(edge).length === 0) return pinned(update.sha256);
    const listed = (await readRollout(edge))?.builds.find((b) => b.build === update.build && b.version === update.version);
    if (listed === undefined) {
      throw new Failure("download", `the release's rollout.signed doesn't list ${versionLabel(update.version)}, the build the workspace named: nothing was installed`);
    }
    return pinned(listed.sha256);
  }
  return releaseOf(update.version, feed);
}

/** The channel's newest build and its sums, from one release.json; a newest build other than `to` is refused. */
async function releaseOf(to: string, feed: Feed): Promise<Sums> {
  const r = await build(feed);
  if (r.cliVersion !== to)
    throw new Failure(
      "download",
      `the channel's newest build is now ${r.cliVersion ? versionLabel(r.cliVersion) : "none"}, not the workspace's ${versionLabel(to)}: update again`,
    );
  return r.sums;
}

export type NodeUpdate = { version: string; channel: string; flavour?: string; build?: string; sha256?: Record<string, string> };

/** Downloads `update.version` ahead of the update, checked, and keeps it beside the node's binary with the sums.
 * `edge` is the release whose signed rollout lists a named build: `feed` itself in a test. */
export function fetch(update: NodeUpdate, p: Place, feed: Feed, edge: Feed = feed): Promise<void> {
  return exclusive(async () => {
    const to = update.version;
    const asset = target(update, p);
    // Nothing the update that follows could install.
    if (runs(update, p) || !p.releaseBuild || !p.services.some((s) => !isHubService(s))) return;
    const s = await sumsOf(update, feed, edge);
    keepSums(p, to, s);
    // This binary is the hub's too, which the hub puts in place itself.
    if (p.services.some(isHubService) || (await isBuild(p.exe, s, asset)) || (await isBuild(fetched(p), s, asset))) return;
    await checkedTo(feed, s, asset, fetched(p));
  });
}

export type Staged = { kind: "current" } | { kind: "restarting"; plan: Plan };

/** Puts `update.version` in place, checked, keeping `previous` (the running binary) for a rollback. */
export function stage(update: NodeUpdate, p: Place, feed: Feed, previous: () => Uint8Array, edge: Feed = feed): Promise<Staged> {
  const to = update.version;
  let asset: string;
  try {
    asset = target(update, p);
  } catch (error) {
    return Promise.reject(error);
  }
  if (runs(update, p)) return Promise.resolve({ kind: "current" });
  const service = p.services.find((s) => !isHubService(s));
  if (!service)
    return Promise.reject(
      new Failure(
        "restart",
        "this node doesn't run as the service `fleetd machine add` sets up, so it can't restart itself: run `fleetd update` on this machine",
      ),
    );
  if (!p.releaseBuild)
    return Promise.reject(new Failure("install", "this node runs a local build of fleetd: install a release with curl -fsSL https://fleetd.sh | sh"));
  // A fetch still downloading this build finishes first.
  return exclusive(async () => {
    const nextPath = fetched(p);
    // Avoid hashing the same multi-tens-of-MB binary twice while validating kept sums and install state.
    const hashes = new Map<string, string | null>();
    const matches = async (path: string, sums: Map<string, string>): Promise<boolean> => {
      const want = sums.get(asset);
      if (want === undefined) return false;
      if (!hashes.has(path)) {
        try {
          hashes.set(path, await fileSha256(path));
        } catch {
          hashes.set(path, null);
        }
      }
      return hashes.get(path) === want;
    };
    const kept = keptSums(p, to);
    const s = kept && ((await matches(p.exe, kept)) || (await matches(nextPath, kept))) ? kept : await sumsOf(update, feed, edge);
    // On the hub's machine the hub's update already put this build at the shared path.
    const inPlace = await matches(p.exe, s);
    const prev = join(dir(p), "fleetd.prev");
    let running: Uint8Array;
    try {
      running = previous();
    } catch (error) {
      throw new Failure("install", `couldn't keep the running binary for a rollback: ${(error as Error).message}; nothing was changed`);
    }
    if (inPlace) {
      try {
        mkdirSync(dir(p), { recursive: true });
        replaceFile(prev, running);
      } catch (error) {
        throw new Failure("install", `couldn't keep the running binary for a rollback: ${(error as Error).message}; nothing was changed`);
      }
    } else {
      if (!(await matches(nextPath, s))) {
        await checkedTo(feed, s, asset, nextPath);
        hashes.delete(nextPath);
      }
      // A Rust session host an older build kept beside it is kept for a rollback only.
      retireHelper(p.exe, prev);
      try {
        mkdirSync(dir(p), { recursive: true });
        // If `p.exe` still holds the exact running binary (already hashed above), hard-link it into `prev`
        // instead of writing and fsyncing a second copy of the binary; `renameSync` below replaces `p.exe` atomically.
        const exeHash = hashes.get(p.exe);
        const canLink = exeHash !== undefined && exeHash !== null && new Bun.CryptoHasher("sha256").update(running).digest("hex") === exeHash;
        let linked = false;
        if (canLink) {
          const prevTmp = `${prev}.tmp-${process.pid}-${Date.now()}`;
          try {
            linkSync(p.exe, prevTmp);
            renameSync(prevTmp, prev);
            linked = true;
          } catch {
            rmSync(prevTmp, { force: true });
          }
        }
        if (!linked) replaceFile(prev, running);
      } catch (error) {
        throw new Failure("install", `couldn't keep the previous binary: ${errText(error)}; nothing was changed`);
      }
      try {
        // `nextPath` is already fsynced when fetched and deleted right after; rename directly on the same filesystem.
        chmodSync(nextPath, 0o755);
        renameSync(nextPath, p.exe);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") {
          try {
            replaceFileFrom(p.exe, nextPath);
          } catch (copyError) {
            throw new Failure("install", `couldn't replace ${p.exe}: ${errText(copyError)}; nothing was changed`);
          }
        } else {
          throw new Failure("install", `couldn't replace ${p.exe}: ${errText(error)}; nothing was changed`);
        }
      }
    }
    rmSync(nextPath, { force: true });
    rmSync(keptSumsPath(p), { force: true });
    return {
      kind: "restarting",
      plan: {
        exe: p.exe,
        prev,
        service,
        from: p.running,
        to,
        health: { kind: "node", up: upPath(p.home) },
        waitSecs: HEALTH_WAIT_SECS,
        verdict: join(dir(p), "node-verdict.json"),
        answered: join(dir(p), "node-answered"),
      },
    };
  });
}

/** The files the node and the watcher of its restart share. */
export type Watch = { answered: string; verdict: string };

function feedOf(update: NodeUpdate): Feed {
  if (update.build !== undefined && update.sha256 !== undefined) {
    if (!/^(?:\d+\.\d+\.\d+|\d{4}\.\d{1,2}\.\d{1,2}\.\d+)$/.test(update.build)) throw new Failure("download", "the workspace named a build this fleetd can't read");
    return buildFeed(update.build);
  }
  // Edge goes out as `nightly`, its name before D203.
  const channel = update.channel === "nightly" || update.channel === "edge" ? "edge" : update.channel === "stable" ? "stable" : undefined;
  if (!channel) throw new Failure("download", "the workspace asked for a channel this fleetd doesn't know");
  return new HttpFeed(baseUrl(channel));
}

/** The release every build's signed rollout is on. */
const edgeFeed = (): Feed => new HttpFeed(baseUrl("edge"));

/** The `fetch` node action, after the node answered it: a failure only means the update downloads the build itself. */
export async function runFetch(update: NodeUpdate, home: string): Promise<void> {
  try {
    await fetch(update, placeHere(home), feedOf(update), edgeFeed());
  } catch (error) {
    console.warn(`${new Date().toISOString()} WARN update: fetching ${update.version} ahead failed: ${(error as Error).message}`);
  }
}

/** The node action: stage the update, then start the watcher that restarts this node. */
export async function run(update: NodeUpdate, home: string, opts: { place?: Place; feed?: Feed; previous?: () => Uint8Array; startWatcher?: (plan: Plan, path: string) => void } = {}): Promise<{ message: string; watch?: Watch }> {
  const p = opts.place ?? placeHere(home);
  const staged = await stage(update, p, opts.feed ?? feedOf(update), opts.previous ?? runningBinary, opts.feed ?? edgeFeed());
  if (staged.kind === "current") return { message: `already runs ${versionLabel(update.version)}` };
  const { plan } = staged;
  try {
    (opts.startWatcher ?? startWatcher)(plan, planPath(p));
  } catch (error) {
    try {
      restore(plan.exe, plan.prev);
    } catch {}
    throw new Failure("restart", `couldn't start the restart (${(error as Error).message}), so the previous binary was put back`);
  }
  return { message: `restarting on ${versionLabel(plan.to)}`, ...(plan.answered ? { watch: { answered: plan.answered, verdict: plan.verdict } } : {}) };
}

/** After the node answered "restarting": the watcher's verdict, if this process lives to read it. A restart that
 * happened ends this process first, so a verdict read here means the service manager refused the restart. */
export async function notRestarted(verdict: string, waitMs: number): Promise<Failure | undefined> {
  const end = Date.now() + waitMs;
  for (;;) {
    const v = existsSync(verdict) ? readVerdict(verdict) : undefined;
    if (v && v.state !== "done") return new Failure((v.stage ?? "restart") as UpdateStage, v.message);
    if (Date.now() >= end) return undefined;
    await Bun.sleep(200);
  }
}
