// The shape of the adapter that puts another git host behind the train (./other_hosts.ts): fleetd's client for a host (`HostApi`,
// fleetd/hub/train/host_api.ts) answers `(repo, …)`, and the train asks `(service, team, repo, …)`, so a client is
// opened per team and repo and its answers handed on. Types only: GitHub's own readers are ./github.ts's.
//
// Which host a repo is on is `byHost`'s to say (src/hosts/index.ts); `forRepo` (src/github/index.ts) refuses any other
// host's repo before any token.
import type { Service } from "../area.ts";
import type { TrainGithub } from "./host.ts";
import type { RevertsGithub } from "./reverts.ts";
import type { UpToDateGithub } from "./up_to_date.ts";
import type { VerifyGithub } from "./verify.ts";
import type { AfterGithub } from "./watched.ts";

export { supported, UNSUPPORTED, type Unsupported } from "../github/unsupported.ts";

/** Everything the train asks of a git host, by who asks: what the adapter must answer, whole. */
export type TrainHost = {
  readonly train: TrainGithub;
  readonly after: AfterGithub;
  readonly reverts: RevertsGithub;
  readonly upToDate: UpToDateGithub;
  readonly verify: VerifyGithub;
};
/** Every method of them by name. */
export type TrainHostMethod = { [K in keyof TrainHost]: keyof TrainHost[K] }[keyof TrainHost];

/** The client's methods `K` as the train asks them: the same, for a team, the client opened first. */
export type OnHost<C, K extends keyof C> = {
  [M in K]: C[M] extends (repo: string, ...args: infer A) => Promise<infer R> ? (service: Service, team: string, repo: string, ...args: A) => Promise<R> : never;
};

/**
 * The train's methods that aren't one of `HostApi`'s by the same name and arguments, each with those it is made of
 * (none: `HostApi` has nothing for it). The adapter hands every other one straight on (`OnHost`).
 */
export type MadeOf = {
  checkSuites: never;
  checks: "allCheckRuns" | "statuses";
  rebase: "updateBranch";
  status: "postTrainStatus";
  comment: "postReviewComment" | "editReviewComment";
  required: "ciConfig";
  rules: "ciConfig";
  ciRules: "ciConfig";
  headRuns: "shaRuns";
  cancelRun: never;
  commitDiff: "commitPatchId";
  reach: "repoExists";
  /** Its text, or why it isn't read, where `HostApi` gives the text alone. */
  file: "reviewFile";
  /** `HostApi`'s takes `checkedBase`, which a host other than GitHub always needs, and answers a `MergeOutcome`. */
  merge: "merge";
  /** `HostApi`'s takes `draft`. */
  openPull: "openPull";
  /** `HostApi`'s answers the findings read, where the train reads GitHub's own answer to the hub's query. */
  people: "people";
  pullsFrom: "pullsFor";
  retarget: "editPull";
  editBody: "editPull";
  /** `HostApi`'s takes no branch. */
  shaRunEvents: "shaRunEvents";
  mergedBy: never;
  /** Asked only of a host that re-runs jobs. */
  hitTimeLimit: never;
  checkAttempts: never;
  holdActor: never;
  issueComments: never;
  /** `HostApi`'s answers the PRs, of which the bisect wants the numbers. */
  mergedPullsOf: "mergedPullsOf";
};
/** The train's methods `HostApi` answers as they stand. */
export type HandedOn = Exclude<TrainHostMethod, keyof MadeOf>;
