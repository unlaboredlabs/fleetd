// A PR's build for a person's screen (the hub's hub/machine_roles/builds.ts): the newest of the PR head's CI runs
// that uploaded an artifact named for the kind (an Android build: "android" or "apk" in its name), and the one .apk
// it holds, at most FILE_MAX. The hub reads them with its `gh`; here it is the team's own GitHub App over GitHub's
// HTTP API (src/github `forRepo`), and the PR must be one of the project's repos' (the projects area's `repos`).
//
// Nothing here holds a transaction while it waits on GitHub. The artifact's zip comes from where GitHub redirects
// its download, through `guardedFetch` (a public address only, at most ZIP_MAX, under a deadline), and is opened
// with the hub's own zip reader (fleetd/hub/intake/zip), one download and unpacking at a time on the instance: an
// .apk inflates to at most ENTRY_MAX, and no more than RATIO times what was downloaded. A screen with a PR reads its
// build in the service's own time, after screen_open has answered (./screens.ts `opening`).
import { isGitHubRepo, repoKeyOf } from "fleetd/shared/git_host";
import type { ProjectRef, ScreenPr, SessionKind } from "fleetd/contracts";
import { Turns } from "fleetd/hub/intake/preview";
import { ENTRY_MAX, Zip } from "fleetd/hub/intake/zip";
import { type Build, FILE_MAX, type Found, namedFor, noun } from "fleetd/hub/machine_roles/device_steps";
import { ToolError } from "fleetd/shared/errors";
import { perInstance, type Service } from "../area.ts";
import { FetchRefused, guardedFetch } from "../artifacts/fetch.ts";
import { type BuildReads, buildReads } from "../github/build_reads.ts";
import { type Auth, forRepo, type Github } from "../github/index.ts";
import { repos } from "../projects/store.ts";
import type { Builds } from "./seams.ts";

/** The head's runs looked through (the hub's RUNS). */
const RUNS = 10;
/** An artifact's zip at most: it holds the one .apk, at most FILE_MAX, and little else. */
export const ZIP_MAX = FILE_MAX + (4 << 20);
/** How much bigger an entry may inflate than the whole zip it came in: an .apk barely compresses. */
export const RATIO = 8;
/** How long one download may take, start to end. */
const DOWNLOAD_MS = 120_000;

/** Downloads and unpackings of builds on this instance: one at a time, each holding up to ZIP_MAX and FILE_MAX. */
export const unpacks = perInstance(() => new Turns(1));

const failed = (message: string) => new ToolError("failed", message, "Pick another PR, or open the screen without one.");

/** GitHub for a repo of the team's: the team's App (src/github `forRepo`), undefined where it isn't installed. */
export type Reach = (team: string, repo: string) => Promise<{ github: Github; auth: Auth } | undefined>;

/** GitHub for the PR's repo, refused in plain words when the team's App doesn't reach it. */
async function github(reach: Reach, team: string, repo: string): Promise<BuildReads> {
  const at = await reach(team, repo);
  if (!at) throw failed(`The workspace's GitHub App isn't installed on ${repo}, so its PRs' builds can't be read.`);
  return buildReads(at);
}

/** `asked`, a refusal in plain words that begins with `what`. */
async function read<T>(asked: Promise<T>, what: string): Promise<T> {
  try {
    return await asked;
  } catch (e) {
    throw failed(`${what}: ${(e as Error).message}.`);
  }
}

/** PR `pr`'s build for a `kind` screen of project `r`, or why there is none, in plain words. */
async function find(service: Service, reach: Reach, team: string, r: ProjectRef, pr: ScreenPr, kind: SessionKind): Promise<Found> {
  const repo = pr.repo;
  const keys = await service.db.transaction(team, async (tx) => (await repos.of(tx, r)).map((x) => x.repoKey ?? ""));
  if (!isGitHubRepo(repo) || !keys.some((k) => k.toLowerCase() === repoKeyOf(repo.toLowerCase()))) {
    throw new ToolError("invalid", `${repo} isn't a repository of this bot.`, "Pick a PR from pr_list for this bot.");
  }
  const gh = await github(reach, team, repo);
  const what = noun(kind);
  const number = pr.number;
  const sha = await read(gh.headSha(repo, number), `PR #${number} of ${repo} couldn't be read`);
  const short = sha.slice(0, 7);
  const runs = await read(gh.shaRuns(repo, sha, RUNS), `PR #${number}'s CI runs couldn't be read`);
  const all = runs.slice(0, RUNS);
  let running = false;
  let expired = false;
  for (const run of all) {
    if ((run.status ?? "") !== "completed") running = true;
    const listed = await read(gh.artifacts(repo, run.id), `PR #${number}'s CI artifacts couldn't be read`);
    for (const a of listed.filter((a) => namedFor(a.name, kind))) {
      if (a.expired) {
        expired = true;
        continue;
      }
      return { runId: run.id, artifact: a.name, sha };
    }
  }
  if (running) throw failed(`PR #${number}'s CI is still running on its head (${short}): its ${what} isn't there yet. Try again once it's done.`);
  if (expired) throw failed(`PR #${number}'s ${what} has expired: GitHub keeps CI artifacts only so long. Re-run its CI, or push to it, to build it again.`);
  if (all.length === 0) throw failed(`PR #${number}'s head (${short}) has no CI runs, so no ${what}.`);
  throw failed(`PR #${number}'s head (${short}) has no ${what}: none of its CI runs uploaded an artifact named for Android (an .apk).`);
}

/** Downloads the build `find` found and reads its .apk: the first by path, as the hub takes it. */
async function fetchBuild(service: Service, reach: Reach, team: string, pr: ScreenPr, kind: SessionKind, found: Found): Promise<Build> {
  const repo = pr.repo;
  const number = pr.number;
  const what = noun(kind);
  const gh = await github(reach, team, repo);
  const listed = await read(gh.artifacts(repo, found.runId), `PR #${number}'s CI artifacts couldn't be read`);
  const artifact = listed.find((a) => a.name === found.artifact && !a.expired);
  if (!artifact) throw failed(`PR #${number}'s artifact ${found.artifact} is gone from its CI run.`);
  if ((artifact.size_in_bytes ?? 0) > ZIP_MAX) throw failed(`PR #${number}'s ${what} is ${(artifact.size_in_bytes ?? 0) >> 20} MiB, more than the ${FILE_MAX >> 20} MiB a screen takes.`);
  return await unpacks(service).run(async () => {
    // GitHub answers the download with where the zip is, a link that works for a minute.
    const where = await read(gh.artifactUrl(repo, artifact.id), `PR #${number}'s ${what} didn't download`);
    let zip: Uint8Array;
    try {
      zip = (await guardedFetch(service, where, { team, maxBytes: ZIP_MAX, timeoutMs: DOWNLOAD_MS })).body;
    } catch (e) {
      const why = e instanceof FetchRefused && e.reason === "too_large" ? `it is more than the ${FILE_MAX >> 20} MiB a screen takes` : (e as Error).message;
      throw failed(`PR #${number}'s ${what} didn't download: ${why}.`);
    }
    const opened = Zip.open(zip);
    const file = opened?.names().filter((name) => name.toLowerCase().endsWith(".apk")).sort()[0];
    if (!opened || file === undefined) throw failed(`PR #${number}'s artifact ${found.artifact} holds no .apk file.`);
    const bytes = await opened.bytes(file);
    // The reader stops at ENTRY_MAX: one that long may have been cut, and a cut .apk doesn't install.
    if (!bytes || bytes.length >= ENTRY_MAX || bytes.length > FILE_MAX || bytes.length > zip.length * RATIO) {
      throw failed(`PR #${number}'s ${what} can't be read: it is damaged, or more than the ${FILE_MAX >> 20} MiB a screen takes.`);
    }
    return { name: `pr-${number}.apk`, bytes };
  });
}

/** The builds a served instance reads: the team's App (or `reach`, a test's), the project's repos, one unpacking at a time. */
export const githubBuilds = (service: Service, reach: Reach = (team, repo) => forRepo(service, team, repo)): Builds => ({
  find: (team, r, pr, kind) => find(service, reach, team, r, pr, kind),
  fetch: (team, _r, pr, kind, found) => fetchBuild(service, reach, team, pr, kind, found),
});
