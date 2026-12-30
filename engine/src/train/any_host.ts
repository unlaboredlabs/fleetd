// What the service's own train asks of a git host, whichever host the repo is on: GitHub through the team's App
// (./github.ts), GitCafe and Origin through fleetd's clients (./other_hosts.ts); and fleetd's own record for a change
// without a pull request (./own_host.ts). Made where they are first needed, as
// ./github.ts reads the rules of modules that ask it.
import { byHost } from "../hosts/index.ts";
import { afterMergeGithub, revertsGithub, trainGithub, upToDateGithub, verifyGithub } from "./github.ts";
import type { TrainGithub } from "./host.ts";
import { OTHER_HOSTS } from "./other_hosts.ts";
import { ownGit } from "./own_git.ts";
import { withOwn } from "./own_host.ts";
import type { RevertsGithub } from "./reverts.ts";
import type { UpToDateGithub } from "./up_to_date.ts";
import type { VerifyGithub } from "./verify.ts";
import type { AfterGithub } from "./watched.ts";

export const anyTrain = (): TrainGithub => withOwn(byHost<TrainGithub>(trainGithub(), OTHER_HOSTS.train), ownGit(afterMergeGithub().defaultBranch));
export const anyAfter = (): AfterGithub => byHost<AfterGithub>(afterMergeGithub(), OTHER_HOSTS.after);
export const anyReverts = (): RevertsGithub => byHost<RevertsGithub>(revertsGithub(), OTHER_HOSTS.reverts);
export const anyVerify = (): VerifyGithub => byHost<VerifyGithub>(verifyGithub(), OTHER_HOSTS.verify);
export const anyUpToDate = (): UpToDateGithub =>
  byHost<UpToDateGithub>({ ...upToDateGithub(), defaultBranch: afterMergeGithub().defaultBranch }, OTHER_HOSTS.upToDate);
