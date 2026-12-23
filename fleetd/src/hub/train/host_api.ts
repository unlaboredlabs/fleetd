// The hub's own readers of the git hosts. What it asks of one is `HostApi` (host_types.ts), which this passes on whole.
import type { GhRunner } from "./gh.ts";
import { type Sleep, TrainGitHub } from "./github.ts";
import type { FreshLike } from "./seams.ts";

export * from "./host_types.ts";

/** A part's own readers of the hosts: `gh` GitHub's calls, `fresh` where it says whether GitHub answers. */
export const hostReaders = (gh: GhRunner, fresh: FreshLike, now: () => number, sleep: Sleep): { readonly github: TrainGitHub } => ({
  github: new TrainGitHub(gh, fresh, now, sleep),
});
