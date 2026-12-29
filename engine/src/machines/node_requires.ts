// What this service requires of a team's own machines, and whether the build it offers them brings it. Some work runs
// only where the node has a capability, with no other route on that machine: OpenAI models run on Codex alone
// (CAP_CODEX), so a linked node without it can't run them, and is told to update. The update it can be offered is the
// build ./node_update.ts picks: that of the fleetd commit this service is made with ("the pinned commit" here) as
// rollout.json lists it, else the newest build that commit contains.
//
// Should the service be made with a commit that added a capability before a build exists for that commit, the newest
// build that commit contains is older than the capability: every build with it is newer than the pinned commit, and no
// machine is sent past that. A machine already running newer than that older build would count as current, never be
// offered an update, and still be told to update before it could run OpenAI work, so that work would keep landing on it
// and failing.
//
// So each such requirement is listed in node_requires.json with the first build that brings it (`since`, a build number,
// built or not: numbers follow fleetd's main). A check before a change lands (`gate`) refuses a change that would start
// requiring one the offered build doesn't verifiably bring, judged on rollout.json as it stands: the change waits there
// while the pinned commit's own build is still to be published, and fails once it can't be. A change that requires
// nothing new is never held by it, whatever rollout.json says (a build pulled after it went out, GitHub away), so a
// repair, a revert or a newer fleetd still ships.
import listed from "./node_requires.json" with { type: "json" };
import { type Contains, type NodeTarget, pinOrBefore, releasedCmp } from "./node_update.ts";

/** A capability some work can't run without on a team's own machine. */
export type Requirement = {
  /** As the node advertises it (fleetd/shared/node_link's CAP_*). */
  capability: string;
  /** The first fleetd build that brings it: `0.9.372`. */
  since: string;
  /** What needs it, in words. */
  for: string;
  /** The commit of this service (40 hex) that first refused work without it, for one required before this list declared
   * it: a base that contains that commit required it, listed there or not. A requirement a change brings in has none:
   * the commit it lands in is where it starts. */
  requiredFrom?: string;
};

/** node_requires.json's text, or why it isn't one. */
export function parseRequires(value: unknown): Requirement[] {
  if (!Array.isArray(value)) throw new Error("node_requires.json is not a list");
  return value.map((r, i) => {
    const { capability, since, for: what, requiredFrom } = (r ?? {}) as Record<string, unknown>;
    if (typeof capability !== "string" || !/^[a-z0-9_]+$/.test(capability)) throw new Error(`node_requires.json[${i}]: capability isn't one`);
    if (typeof since !== "string" || !/^\d+\.\d+\.\d+$/.test(since)) throw new Error(`node_requires.json[${i}]: since isn't a build number`);
    if (typeof what !== "string" || what.length === 0) throw new Error(`node_requires.json[${i}]: for is empty`);
    if (requiredFrom !== undefined && (typeof requiredFrom !== "string" || !/^[0-9a-f]{40}$/.test(requiredFrom))) throw new Error(`node_requires.json[${i}]: requiredFrom isn't a commit`);
    return { capability, since, for: what, ...(requiredFrom !== undefined ? { requiredFrom } : {}) };
  });
}

/** What this release requires of the teams' own machines. */
export const NODE_REQUIRES: readonly Requirement[] = parseRequires(listed);

/** A node capability some work was refused for without being declared in node_requires.json. */
class UndeclaredRequirement extends Error {
  constructor(readonly capability: string) {
    super(`the node capability ${capability} is required but not declared: add it to src/machines/node_requires.json with the first fleetd build that brings it`);
  }
}

/**
 * The declared requirement on `capability`. Every refusal of work for a node capability the machine lacks goes through
 * here (`lacking`), and an undeclared one throws, whether or not the machine has it: the first test or run of a new
 * requirement fails until it is declared, and once declared `gate` judges it. No source is scanned.
 */
export function requirement(capability: string): Requirement {
  const r = NODE_REQUIRES.find((x) => x.capability === capability);
  if (!r) throw new UndeclaredRequirement(capability);
  return r;
}

/** The declared requirement on `capability` when `node` lacks it; undefined when it has it. */
export function lacking(capability: string, node: { capabilities: readonly string[] }): Requirement | undefined {
  const r = requirement(capability);
  return node.capabilities.includes(r.capability) ? undefined : r;
}

/** What a linked machine on `nodeVersion` without `r` is told, and whether an update offered to it brings `r`. */
export type Advice = {
  /** In words, for the person. */
  why: string;
  /** True: "update fleetd, then try again" holds. False: no update offered to it does yet. Undefined: the offer
   * (`target`, the build ./node_update.ts sends) couldn't be read, so neither is claimed. */
  update: boolean | undefined;
};

/** `tried`: the machine's node_updates row, as a build that rolled back or failed on it is never asked of it again. */
export function advice(r: Requirement, nodeVersion: string, target: NodeTarget | undefined, tried?: { to: string; state: string }): Advice {
  if (!target) return { why: `This machine needs fleetd ${r.since} or later to run ${r.for}, and whether a fleetd update offered here brings it couldn't be read.`, update: undefined };
  const none = noUpdateBrings(r, nodeVersion, target, tried);
  return none ? { why: none, update: false } : { why: `This machine needs a fleetd update to run ${r.for}.`, update: true };
}

/** What `head` requires that `base` didn't, by capability: a change's new requirements, for the checks before it lands
 * and before a deploy. */
export function introduced(base: readonly Requirement[], head: readonly Requirement[]): Requirement[] {
  return head.filter((r) => !base.some((b) => b.capability === r.capability));
}

type Listed = { commit?: unknown; version?: unknown; sha256?: unknown; hubPassedAt?: unknown; haltedAt?: unknown; pulledAt?: unknown };
const buildsOf = (rollout: unknown): Listed[] => {
  const builds = (rollout as { builds?: unknown })?.builds;
  return Array.isArray(builds) ? (builds as Listed[]) : [];
};

/** The CLI builds a linked machine updates to, one a platform (fleetd's update `assetOf`, Bun): each must come. */
export const NODE_ASSETS = ["fleetd-bun-darwin-arm64", "fleetd-bun-darwin-x64", "fleetd-bun-linux-arm64", "fleetd-bun-linux-x64"] as const;

/**
 * Whether `target`, the build offered to the teams' machines, brings `r`: numbered `since` or later, not halted or
 * pulled, past its first ring's self-check (`hubPassedAt`) in rollout.json, and listing a checksum for every platform's
 * build (NODE_ASSETS), as a machine updates only to its own platform's. A build only published, or one that failed or
 * skipped that check, is no evidence: it doesn't count. That the files are there to download is `absentAssets`'.
 */
function brings(rollout: unknown, target: NodeTarget | undefined, r: Requirement): boolean {
  if (!target || target.held) return false;
  if ((releasedCmp(target.version, `${r.since}+00000000`) ?? -1) < 0) return false;
  const b = buildsOf(rollout).find((x) => x.version === target.version);
  return b !== undefined && passed({ ...b, sha256: target.sha256 });
}

const passed = (b: Listed): boolean =>
  typeof b.hubPassedAt === "string" && b.haltedAt === undefined && b.pulledAt === undefined && NODE_ASSETS.every((a) => typeof (b.sha256 as Record<string, unknown> | undefined)?.[a] === "string");

/** The commit of the newest build in `rollout` that counts so (`brings`): the one this service takes next. */
export function offered(rollout: unknown): string | undefined {
  const commit = buildsOf(rollout).find((b) => passed(b) && typeof b.commit === "string" && /^[0-9a-f]{40}$/.test(b.commit))?.commit;
  return commit as string | undefined;
}

/**
 * Which of `target`'s platform builds its own release (`build-<number>`, GitHub's answer for its tag; undefined: there
 * is none) doesn't have to download as a machine fetches it: under its own name (`<asset>-<first 16 hex of its
 * SHA-256>`), uploaded, not empty, and with that SHA-256 where GitHub gives one. Empty: every one is there.
 */
function absentAssets(release: unknown, target: NodeTarget): string[] {
  const assets = (release as { assets?: unknown } | undefined)?.assets;
  const listed = Array.isArray(assets) ? (assets as { name?: unknown; state?: unknown; size?: unknown; digest?: unknown }[]) : [];
  return NODE_ASSETS.filter((a) => {
    const sha = target.sha256[a];
    if (typeof sha !== "string") return true;
    const f = listed.find((x) => x?.name === `${a}-${sha.slice(0, 16)}`);
    return !f || f.state !== "uploaded" || typeof f.size !== "number" || f.size <= 0 || (typeof f.digest === "string" && f.digest !== `sha256:${sha}`);
  });
}

/** One side of a change: the fleetd commit it is made with (`pin`) and what it requires. */
export type Side = { pin: string; requires: readonly Requirement[] };
/** `pass`: nothing new is stranded; `wait`: the pinned commit's own build may still come; `fail`: it would strand
 * machines. */
export type Gate = { act: "pass" | "wait" | "fail"; why: string; notes: string[] };

const label = (version: string | undefined) => (version ? (/^(\d+\.\d+\.\d+)/.exec(version)?.[1] ?? version) : "no build");
const short = (commit: string) => commit.slice(0, 9);
const same = (a: readonly Requirement[], b: readonly Requirement[]) => {
  const key = (rs: readonly Requirement[]) => rs.map((r) => `${r.capability}@${r.since}`).sort().join(",");
  return key(a) === key(b);
};

/**
 * Whether `head` may go out over `base` (the last commit admitted before it; none: nothing was required). Fails only
 * when `head` leaves a requirement unbrought that `base` brought or didn't have: one already unbrought before stays a
 * note, so a repair isn't held behind the failure it fixes. A side that changes neither the pinned commit nor the
 * requirements is passed unread. `release` reads a build's own release (GitHub's answer for `build-<number>`, undefined
 * when there is none), so a build counts only with its files there to download. Where the offered build brings all, the
 * base's pinned commit isn't looked up: a recovery onto a usable build never waits on it.
 */
export async function gate(head: Side, base: Side | undefined, read: () => Promise<unknown>, containsFor: (pin: string) => Contains, release: (build: string) => Promise<unknown>): Promise<Gate> {
  if (base && base.pin === head.pin && same(base.requires, head.requires)) {
    return { act: "pass", why: "neither the fleetd pin nor what the cloud requires of the teams' machines changes", notes: [] };
  }
  const unread = (e: unknown): Gate => ({ act: "wait", why: `what the teams' machines would be offered couldn't be read: ${e instanceof Error ? e.message : String(e)}`, notes: [] });
  let rollout: unknown;
  let target: NodeTarget | undefined;
  let absent: string[] = [];
  try {
    rollout = await read();
    target = await pinOrBefore(rollout, head.pin, containsFor(head.pin));
    if (target && head.requires.some((r) => brings(rollout, target, r))) absent = absentAssets(await release(target.build), target);
  } catch (e) {
    // Unread is not evidence: this change takes another fleetd or requires something new, so it waits, and fails at the
    // deadline.
    return unread(e);
  }
  const missing = head.requires.filter((r) => absent.length > 0 || !brings(rollout, target, r));
  const offered = `the teams' machines are offered fleetd ${label(target?.version)}${target?.held ? ` (${target.held})` : ""}${absent.length > 0 ? ` (its release lacks ${absent.join(", ")})` : ""}`;
  if (missing.length === 0) return { act: "pass", why: `${offered}, which brings all the cloud requires`, notes: [] };
  let before: Requirement[] = [];
  try {
    if (base) {
      const was = await pinOrBefore(rollout, base.pin, containsFor(base.pin));
      before = base.requires.filter((r) => !brings(rollout, was, r));
    }
  } catch (e) {
    return unread(e);
  }
  const words = (rs: Requirement[]) => rs.map((r) => `${r.for} (${r.capability}, fleetd ${r.since} on)`).join("; ");
  const fresh = introduced(before, missing);
  const notes = missing.length > fresh.length ? [`still unbrought, as before this change: ${words(missing.filter((r) => !fresh.includes(r)))}; ${offered}`] : [];
  if (fresh.length === 0) return { act: "pass", why: `nothing newly stranded: ${offered}`, notes };
  const own = buildsOf(rollout).find((b) => b.commit === head.pin);
  const why = `${offered}, which doesn't bring ${words(fresh)}: a machine without it would be told to update and never be offered one`;
  if (!own) return { act: "wait", why: `${why}. fleetd ${short(head.pin)}'s own build isn't in rollout.json yet; pin a commit whose build is published if it never comes`, notes };
  if (own.haltedAt === undefined && own.pulledAt === undefined && typeof own.hubPassedAt !== "string") {
    return { act: "wait", why: `${why}. fleetd ${short(head.pin)}'s own build hasn't passed its first ring yet`, notes };
  }
  return { act: "fail", why: `${why}. Pin a fleetd commit whose published build brings it, or require it later`, notes };
}

/**
 * What a linked machine on `nodeVersion` without `r` is told when work needs it, when no update the workspace offers
 * it brings `r`: a person then chooses another route rather than wait on an update that never comes. Undefined while one
 * does, or while the offer is unknown (`target` unread), which the caller words as unknown. Offered is as
 * ./node_update.ts sends it: the target, not halted or pulled, newer than the machine, and not one that already
 * rolled back or failed on it (`tried`, its node_updates row), as that one is never asked of it again.
 */
function noUpdateBrings(r: Requirement, nodeVersion: string, target: NodeTarget | undefined, tried?: { to: string; state: string }): string | undefined {
  if (!target) return undefined;
  const gaveUp = tried?.to === target.version && (tried.state === "rolled_back" || tried.state === "failed") ? tried.state.replace("_", " ") : undefined;
  const newer = !target.held && !gaveUp && (releasedCmp(nodeVersion, target.version) ?? -1) < 0;
  if (newer && (releasedCmp(target.version, `${r.since}+00000000`) ?? -1) >= 0) return undefined;
  const offers = `it offers fleetd ${label(target.version)}${target.held ? `, ${target.held}` : gaveUp ? `, which ${gaveUp} on this machine` : ""}`;
  return `This machine's fleetd ${label(nodeVersion)} can't run ${r.for}, and no fleetd update this workspace offers brings that yet (it comes with fleetd ${r.since}; ${offers}).`;
}
