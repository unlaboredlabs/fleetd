// Who merges a Change (the hub's train/service.ts `mergeDecision` and `noteDecision`): its bot's Who merges and risk
// rules (the host's `whoMerges`) and its PR's files, judged by the hub's own `decide` (hub/train/merge_rules.ts). The
// one decision the train asks before it takes a ready PR (./merge.ts `gather`), right before it merges one alone
// (`merging`), and of each member of a batch before the batch lands (`land`, `beforeLanding`): merge only when it
// isn't `person`. A red base's fix is told apart by the same files (./red_fix.ts). Where people merge, the PR's files are read from GitHub once per head on each instance. What can't
// be read holds the PR: a merge can't be taken back, a wait for the next step can.
import type { Change } from "fleetd/contracts";
import { decide, type MergeDecision, type MergeFile } from "fleetd/hub/train/merge_rules";
import { askedToMerge } from "fleetd/hub/train/notes";
import { perInstance, type Service, type Tx } from "../area.ts";
import { type TrainDeps, update } from "./changes.ts";
import * as records from "./records.ts";
import { warnHourly } from "./warn.ts";

/** A transaction as the team, for the step's reads and writes. */
export type Read = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;

/** Each PR's files as this instance last read them, by `team repo#n@head:patch`: a changed diff is read again. */
const filesRead = perInstance(() => new Map<string, MergeFile[] | undefined>());
/** The most PRs' files an instance keeps: the oldest read goes first. */
const FILES_KEPT = 1000;

/** The PR's files at the Change's head; undefined when GitHub can't list them all, or doesn't answer. */
export async function filesOf(deps: TrainDeps, service: Service, team: string, change: Change): Promise<MergeFile[] | undefined> {
  const kept = filesRead(service);
  const key = `${team} ${change.repo}#${change.prNumber}@${change.headSha}:${change.patchId}`;
  if (kept.has(key)) return kept.get(key);
  let files: MergeFile[] | undefined;
  try {
    files = await deps.github.pullFiles(service, team, change.repo, change.prNumber);
  } catch (error) {
    warnHourly(service, `files ${change.changeId}`, "not read", `train: files of ${change.changeId} not read, so it waits for a person this step: ${(error as Error).message}`);
    return undefined;
  }
  if (kept.size >= FILES_KEPT) kept.delete(kept.keys().next().value!);
  kept.set(key, files);
  return files;
}

/**
 * Who merges the Change, by its bot's Who merges and risk rules: `fleetd` and `rule` merge, `person` waits for one.
 * A bot whose host says nothing (`whoMerges` absent) is one fleetd merges. One a person pressed Merge on as it stands is
 * `asked`: read afresh, as they may press while the step holds an older copy. Every other check still stands before it.
 */
export async function mergeDecision(deps: TrainDeps, service: Service, team: string, read: Read, change: Change): Promise<MergeDecision> {
  const whoMerges = deps.host.whoMerges;
  if (whoMerges === undefined) return { by: "fleetd" };
  let who: Awaited<ReturnType<typeof whoMerges>>;
  try {
    const got = await read(async (tx) => {
      const now = await records.get(tx, change.changeId);
      return now && now.headSha === change.headSha && askedToMerge(now) ? undefined : await whoMerges(tx, change.projectRef);
    });
    if (got === undefined) return { by: "asked" };
    who = got;
  } catch (error) {
    warnHourly(service, `who ${change.changeId}`, "not read", `train: who merges ${change.changeId} not read, so it waits this step: ${(error as Error).message}`);
    return { by: "person", why: "who merges its bot's PRs couldn't be read" };
  }
  if (who.merges === "fleetd") return { by: "fleetd" };
  return decide(who.merges, who.rules, await filesOf(deps, service, team, change));
}

/** The decision's words, as the PR panel shows them (`Change.mergeRule`); none on a bot fleetd merges. */
export const decisionWords = (decided: MergeDecision): string | undefined =>
  decided.by === "rule" ? `merges itself: ${decided.rule}` : decided.by === "person" ? `waits for a person: ${decided.why}` : undefined;

/** Keeps the decision's words on the Change, if it is still at the head it was decided at. */
export async function noteDecision(tx: Tx, service: Service, change: Change, decided: MergeDecision): Promise<void> {
  const words = decisionWords(decided);
  const now = await records.get(tx, change.changeId, true);
  if (!now || now.headSha !== change.headSha || now.mergeRule === words) return;
  await update(tx, service.clock, change.changeId, [now.state], (c) => {
    const { mergeRule: _, ...rest } = c;
    return words === undefined ? rest : { ...rest, mergeRule: words };
  });
}
