// What the service's own train is given: each repo's git host (./any_host.ts), and what
// ./host.ts reaches in the other areas.
import { anyTrain } from "./any_host.ts";
import type { TrainDeps } from "./changes.ts";
import { HOST, MERGE_MODE, REVIEW_TASKS, WHO_MERGES } from "./host.ts";

export const TRAIN: TrainDeps = { host: { ...HOST, whoMerges: WHO_MERGES, mergeMode: MERGE_MODE }, github: anyTrain(), reviewers: REVIEW_TASKS };
