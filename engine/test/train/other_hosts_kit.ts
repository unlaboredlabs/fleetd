// The service's own train merging on GitCafe and on Origin (../hosts/kit.ts): one pull request at a time, each rebased
// by git and pinned to the head and base its checks ran on. Nothing merges that isn't known to be what was reviewed and
// checked, whatever moved, went unanswered or stopped in the middle.
import { expect } from "bun:test";
import { GhError } from "fleetd/hub/train/host_types";
import { type Kit } from "../hosts/kit.ts";
import { git } from "../hosts/standin.ts";

export const timedOut = () => new GhError("unavailable", "timed out");
/** Every merge asked for was of its PR's head as it then was, on the base's tip, which that head has in it. */
export const pinned = ({ h }: Kit) => {
  for (const { sha, base } of h.merges) expect(git(h.origin, "merge-base", base!.sha, sha)).toBe(base!.sha);
};
