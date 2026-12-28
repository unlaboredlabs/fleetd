// The words of the train's batches: its PR's title and body, the trailers on the squash that lands it, why a ready PR
// stays out of one. Copied from the hub's train/batch.ts, which the package doesn't export (the batch flow itself is
// ./merge.ts); `BATCH_MARKER` and `batchHeads` are imported.
import type { Change } from "fleetd/contracts";
import type { CheckRun } from "fleetd/hub/train/checks";
import type { Checks } from "fleetd/hub/train/rules";
import { BATCH_MARKER } from "fleetd/hub/train/text";
import type { Pull } from "./host.ts";

/** The most PRs one batch holds (the hub's `BATCH_MAX`). */
export const BATCH_MAX = 8;
/** The batch's scratch branch under the checkout's branch prefix (the hub's `scratchBranch(…, "batch")`). */
export const BATCH_BRANCH = "train/batch";
export const MEMBER_LEFT = "a PR left the batch while it formed; the next pass forms it again";
export const NOT_CLOSED = "landed, but its PR is not closed yet";
/** The label on a PR the train landed in a batch (the hub's `MERGED_LABEL`): GitHub shows it Closed. */
export const MERGED_LABEL = "merged";
/** GitHub's own colour for a merged PR. */
export const MERGED_COLOR = "8250df";
export const MERGED_ABOUT = "Merged by the fleetd merge train in a batch commit";
/** The trailer that names a Change on the squash that lands it (contracts `metrics::CHANGE_TRAILER`). */
export const CHANGE_TRAILER = "Fleetd-Change";

/** A ready Change and its PR as the step read it. */
export type Member = { change: Change; pull: Pull };

export const named = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");

export function batchTitle(members: Member[]): string {
  const parts = members.map((m) => {
    const t = (m.pull.title ?? "").trim();
    return t === "" ? `#${m.change.prNumber}` : `${t} (#${m.change.prNumber})`;
  });
  const title = `batch: ${parts.join("; ")}`;
  const chars = [...title];
  return chars.length > 250 ? `${chars.slice(0, 249).join("")}…` : title;
}

export const memberLines = (members: Member[]) => members.map((m) => `- #${m.change.prNumber} ${(m.pull.title ?? "").trim()}`).join("\n");

/** The trailer that names a Change on the squash that lands it, `Fleetd-Change: X12 (T45, W9)`. */
export function changeTrailer(c: Change): string {
  return `${CHANGE_TRAILER}: ${c.changeId} (${c.taskId !== undefined ? `${c.taskId}, ` : ""}${c.workstreamId})`;
}

/**
 * A squash message's body with the Changes' trailers last, in its own trailer block when it ends with one, and before
 * them the `fixes` lines it doesn't say yet (an issue's order's `Fixes #N`, src/github/issues.ts): GitHub closes the
 * issue from the commit, which a PR landed in a batch needs, since GitHub shows it Closed, not Merged.
 */
export function withTrailers(raw: string, changes: Change[], fixes: string[] = []): string {
  const trailers = changes.map(changeTrailer);
  let body = raw.replaceAll("\r\n", "\n").trim();
  const missing = fixes.filter((f, i) => fixes.indexOf(f) === i && !body.includes(f));
  if (missing.length > 0) body = body === "" ? missing.join("\n") : `${body}\n\n${missing.join("\n")}`;
  const last = body.split("\n\n").at(-1) ?? "";
  const block =
    last !== "" &&
    last.split("\n").every((l) => {
      const at = l.indexOf(": ");
      if (at < 0) return false;
      const token = l.slice(0, at);
      return token !== "" && l.slice(at + 2).trim() !== "" && /^[A-Za-z0-9-]+$/.test(token);
    });
  if (body === "") return trailers.join("\n");
  return block ? `${body}\n${trailers.join("\n")}` : `${body}\n\n${trailers.join("\n")}`;
}

export function batchBody(base: string, members: Member[]): string {
  const numbers = members.map((m) => `#${m.change.prNumber}@${m.change.headSha}`);
  return (
    `The fleetd merge train's batch: these ready PRs, each reviewed at its current patch and green on its own, ` +
    `merged onto ${base} in queue order and tested by this PR's one CI run. Once this merges, each is closed ` +
    `with a link here. Red CI sends each through the train alone.\n\n${memberLines(members)}\n\n${BATCH_MARKER} ${numbers.join(" ")}\n`
  );
}

/**
 * Why a ready PR's own head keeps it out of a batch (the hub's `ownChecks`, before a repo's fast set): undefined when
 * it may join. `own` are its runs, `unreported` the checks its base requires that haven't reported.
 */
export function ownWhy(read: Checks, own: CheckRun[], unreported: string[]): string | undefined {
  if (read.kind === "green") return undefined;
  if (read.kind === "none") return "its own head has no checks yet";
  if (read.kind === "red") return `its own head's ${named(read.runs.map((r) => r.name))} failed`;
  const running = own.filter((r) => r.status !== "completed").map((r) => r.name);
  if (running.length > 0) return `its own head's ${named(running)} still running`;
  return `its own head hasn't reported ${named(unreported)} yet`;
}
