// The fix for a red base (the hub's hub/train/red_fix.ts): while the base's CI is red (./main_ci.ts), a PR on the train
// that a fix order for a failing check opened (its order's), or that changes the workflow file of a failing check (a
// job that hangs or runs past its limit is fixed there, with no failing test for a PR to
// name). The status counts it as a fix under way (`mainCiNote`), and the line takes it before the others: alone in
// test-then-merge (./merge.ts `choose`), and in "Merge, then verify" into CI even when the repo's PRs in CI at once
// are at their limit, one fix at a time (./merge.ts `lanes`).
//
// The hub reads the PR's files and the base's workflows into memory at each step and judges from them wherever it
// asks. Here the status asks from any instance with no GitHub at hand: the step that read them (`readFixes`) keeps its
// verdict as a `train_waits` row of kind `red_fix` per Change that fixes the red, at the head it read and for the red
// it read (main's commit and failing checks). The hub's file imports its Train, so its words are copied here.
import type { Change, ChangeState } from "fleetd/contracts";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import { gatedName, type Workflows } from "fleetd/hub/train/next_rules";
import { together, type Tx } from "../area.ts";
import type { TrainHost } from "./host.ts";
import { fixOrder, type MainCi, mainCi } from "./main_ci.ts";
import * as records from "./records.ts";

/** A Change still on its way to merging: what counts as a fix under way (the hub's `ON_ITS_WAY`). */
export const ON_ITS_WAY: ChangeState[] = ["queued", "reviewing", "ready", "rebasing", "ci", "merging", "needs_rebase", "ci_failed"];
/** Why the others wait for a red base's fix: it goes first, alone (the hub's batch.ts `RED_FIX_ALONE`). */
export const RED_FIX_ALONE = "it fixes the red base, so it merges first, on its own";
/** The `train_waits` kind of a Change the step found fixing the red base: at `head`, for the red `state` names. */
export const RED_FIX_WAIT = "red_fix";

const WORKFLOWS = ".github/workflows/";
type Host = Pick<TrainHost, "workstream">;

/** The red a verdict was for: main's commit and its failing checks. */
export const redKey = (ci: MainCi) => `${ci.sha} ${ci.failing.join(",")}`;

/** Whether the base is red and `change` fixes it: its order is a failing check's open fix order, or the step found it. */
export async function fixesRed(tx: Tx, host: Host, change: Change, known?: MainCi): Promise<boolean> {
  const repo = change.repo.toLowerCase();
  const ci = known ?? (await mainCi(tx, repo));
  if (ci?.state !== "red") return false;
  for (const name of ci.failing) {
    const order = (await fixOrder(tx, repo, name))?.order;
    if (order !== undefined && order === change.workstreamId && (await host.workstream(tx, order))?.open === true) return true;
  }
  const [row] = await tx<{ state: string }[]>`select state from train_waits where change_id = ${change.changeId} and kind = ${RED_FIX_WAIT} and head = ${change.headSha}`;
  return row?.state === redKey(ci);
}

/** Whether PR files `files` change the workflow file of a check failing on the base, as `workflows` say which runs it. */
export function touchesFailing(files: MergeFile[], workflows: Workflows | undefined, failing: string[]): boolean {
  const touched = files.flatMap((f) => [f.path, ...(f.previousPath === undefined ? [] : [f.previousPath])]).filter((p) => p.startsWith(WORKFLOWS));
  if (touched.length === 0) return false;
  // Which file runs a failing check unknown (unread, or no check named): any workflow file counts.
  if (workflows === undefined || failing.length === 0) return true;
  const paths = workflows.files.filter(([, names]) => failing.some((check) => names.some((n) => gatedName(n, check)))).map(([path]) => path);
  return touched.some((p) => paths.includes(p));
}

/** What `readFixes` reads GitHub with: the base's workflows, and a PR's files at its Change's head (undefined: unread). */
export type FixReads = { workflows(): Promise<Workflows | undefined>; files(change: Change): Promise<MergeFile[] | undefined> };

/**
 * While the repo's base is red (the hub's `readFixes`): its workflows and the files of each of its Changes on their
 * way, each kept as a verdict for the status and the line; a Change whose files can't be read keeps what it had. Off
 * red, or off the train, a Change's verdict goes.
 */
export async function readFixes(write: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>, repo: string, reads: FixReads, nowMs: number): Promise<void> {
  const seen = await write(async (tx) => {
    const ci = await mainCi(tx, repo);
    const onWay = ci?.state === "red" ? await records.inTrain(tx, repo, ON_ITS_WAY) : [];
    const ids = JSON.stringify(onWay.map((c) => c.changeId));
    await tx`delete from train_waits where repo = ${repo.toLowerCase()} and kind = ${RED_FIX_WAIT} and change_id not in (select jsonb_array_elements_text(${ids}::text::jsonb))`;
    return ci?.state === "red" ? { ci, onWay } : undefined;
  });
  if (!seen || seen.onWay.length === 0) return;
  const workflows = await reads.workflows();
  for (const change of seen.onWay) {
    const files = await reads.files(change);
    if (files === undefined) continue;
    const fix = touchesFailing(files, workflows, seen.ci.failing);
    const checks = seen.ci.failing.filter((name) => touchesFailing(files, workflows, [name]));
    await write(async (tx) => {
      if (!fix) return void (await tx`delete from train_waits where change_id = ${change.changeId} and kind = ${RED_FIX_WAIT}`);
      await tx`
        insert into train_waits (change_id, kind, repo, head, since_ms, state, red_checks) values (${change.changeId}, ${RED_FIX_WAIT}, ${change.repo.toLowerCase()}, ${change.headSha}, ${nowMs}, ${redKey(seen.ci)}, ${JSON.stringify(checks)}::text::jsonb)
        on conflict (team_id, change_id, kind) do update set head = excluded.head, since_ms = excluded.since_ms, state = excluded.state, red_checks = excluded.red_checks
        where train_waits.head <> excluded.head or train_waits.state <> excluded.state or train_waits.red_checks is distinct from excluded.red_checks`;
    });
  }
}

/** After personal priority, the red base's fixes first, keeping train order within each group. */
export async function fixesFirst<T extends { change: Change }>(tx: Tx, host: Host, repo: string, ready: T[]): Promise<T[]> {
  const ci = await mainCi(tx, repo);
  if (ci?.state !== "red") return ready;
  const fixes: T[] = [];
  for (const c of ready) if (await fixesRed(tx, host, c.change, ci)) fixes.push(c);
  const ordered = [...fixes, ...ready.filter((c) => !fixes.includes(c))];
  return ordered.sort((a, b) => Number(!!b.change.urgent) - Number(!!a.change.urgent));
}

/** The red base's fixes on their way to merging (the hub's `redFixes`): the Changes `fixesRed` says yes to, read
 * together. `open` is the failing checks' open fix orders (./main_ci.ts `openFixOrders`). */
export async function redFixes(tx: Tx, repo: string, ci: MainCi, open: Promise<Map<string, string>>): Promise<Change[]> {
  const [onWay, found, checks] = await together(
    records.inTrain(tx, repo, ON_ITS_WAY),
    tx<{ change_id: string; head: string }[]>`select change_id, head from train_waits where kind = ${RED_FIX_WAIT} and state = ${redKey(ci)}`,
    open,
  );
  const orders = new Set(checks.values());
  const at = new Map(found.map((r) => [r.change_id, r.head]));
  return onWay.filter((c) => (c.workstreamId !== undefined && orders.has(c.workstreamId)) || at.get(c.changeId) === c.headSha);
}
