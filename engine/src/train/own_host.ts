// The changes that land without a pull request, on the train's one git host port (`TrainGithub`): asked of one of
// fleetd's own numbers, it is answered from fleetd's record (./own.ts) and git; asked anything else, by the repo's host as
// ever. So the train has one queue, one review and one landing for both ways.
//
// How such a change lands. `rebase` makes one commit of it on the base as that is now, on a branch of the train's own
// (`landBranch`), and that commit is the change's head from then on: it is what is reviewed and what CI runs on. `merge`
// moves the base to exactly that commit, from exactly the commit it was made on, so what lands is what was checked. A base
// that moved in between refuses it, and the change is made anew and checked again.
//
// A server that dies in between: the commit the base is asked to move to is written down first (`own.trying`), and the
// next look at the change finds whether the base has it. The writer's branch is only ever read.
import { readPeople, THREADS, type PullNode } from "fleetd/hub/reviews/people_rules";
import { randomUUID } from "node:crypto";
import { changeLabel, isOwn, ownNumber } from "fleetd/shared/git_host";
import type { MergeFile } from "fleetd/hub/train/merge_rules";
import { addJob, type Service, type Tx } from "../area.ts";
import { GithubError } from "../github/index.ts";
import { supported } from "../github/unsupported.ts";
import { kept } from "../github/told.ts";
import { AlreadyOnBase, type BranchUpdate, GithubRateLimited, GithubUnavailable, type Pull, type TrainGithub } from "./host.ts";
import { loadAppPersonCommentsForPrs } from "./github_threads.ts";
import { CLOSE_DRAFT, syncDraft } from "./draft.ts";
import { take } from "./lease.ts";
import * as own from "./own.ts";
import type { OwnChange } from "./own.ts";
import { DraftReview } from "./people.ts";
import { passed } from "./own_checks.ts";
import type { OwnGit } from "./own_git.ts";

/** A person's hold, as the label a pull request has for it (./merge.ts). */
const HOLD_LABEL = "hold";
const DEFAULT_BRANCH_MS = 10 * 60_000;
/** GitHub's words for a pull request whose base moved since: the train takes the base in and checks again. */
const BASE_MOVED = "Base branch was modified. Review and try the merge again.";

/** The branch the change's commit is on until it lands: `fleetd/land/12` of C12. CI runs on it. */
export const landBranch = (number: number) => `fleetd/land/${number - ownNumber(0)}`;
/** Where the base and the writer's branch are merged to find that commit's files, for that moment only. */
const scratchBranch = (number: number) => `fleetd/scratch/${changeLabel(number)}-${randomUUID()}`;

const TRAILERS = /^(?:[A-Za-z][A-Za-z-]*: .+\n?)+$/;
/** The message of the change's commit: its title and text, and its number as a trailer. */
export function commitMessage(change: Pick<OwnChange, "title" | "body" | "number">): string {
  const label = changeLabel(change.number);
  const body = change.body.replace(/\r\n/g, "\n").trim();
  const last = body.slice(body.lastIndexOf("\n\n") + 1).trim();
  return `${change.title.trim()} (${label})\n\n${body}${body === "" ? "" : TRAILERS.test(last) ? "\n" : "\n\n"}Change: ${label}\n`;
}

const missing = (error: unknown) => error instanceof GithubError && error.status === 404;

export function withOwn(host: TrainGithub, git: OwnGit): TrainGithub {
  const rows = <T>(service: Service, team: string, work: (tx: Tx) => Promise<T>) => service.db.transaction(team, work);
  const get = async (service: Service, team: string, repo: string, n: number): Promise<OwnChange> => {
    const change = await rows(service, team, (tx) => own.get(tx, repo, n));
    if (!change) throw new GithubError(`${repo} has no change ${changeLabel(n)}`, 404);
    return change;
  };
  // Once an advance is in flight a new hold or withdrawal must be refused, even on a different instance.
  const exclusive = async <T>(service: Service, team: string, repo: string, n: number, work: () => Promise<T>): Promise<T> => {
    const lease = await rows(service, team, (tx) => take(tx, service, team, `land:${repo.toLowerCase()}:${n}`));
    if (!lease) throw new GithubError(`${changeLabel(n)} is being updated. Try again in a moment.`, 409);
    lease.start();
    try {
      return await work();
    } finally {
      await lease.release();
    }
  };
  const dropLand = async (service: Service, team: string, repo: string, n: number) => {
    try {
      const branch = landBranch(n);
      const at = await shaOf(service, team, repo, branch);
      if (!at || (await git.defaultBranch(service, team, repo)) === branch) return;
      await rows(service, team, (tx) => own.landRef(tx, repo, n, at, undefined, service.clock.now()));
      await git.drop(service, team, repo, branch, at);
    } catch (error) {
      console.warn(`train: ${landBranch(n)} of ${repo} not deleted: ${(error as Error).message}`);
    }
  };
  const shaOf = (service: Service, team: string, repo: string, branch: string) =>
    host.branchSha(service, team, repo, branch).then((sha) => sha.toLowerCase(), (error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });

  const landed = async (service: Service, team: string, change: OwnChange, sha: string): Promise<OwnChange> => {
    await rows(service, team, async (tx) => {
      const close = await own.landed(tx, change.repo, change.number, sha, service.clock.now());
      if (close) await addJob(tx, CLOSE_DRAFT, { repo: change.repo, number: change.number });
    });
    await dropLand(service, team, change.repo, change.number);
    return await get(service, team, change.repo, change.number);
  };

  /** The change with its branches as they are now: one that landed, or whose branch went, is written down as such first. */
  const look = async (service: Service, team: string, repo: string, n: number): Promise<{ change: OwnChange; tip?: string; base?: string }> => {
    let change = await get(service, team, repo, n);
    const pending = change.tried.length && !change.landedSha ? await rows(service, team, (tx) => own.pending(tx, repo, n)) : [];
    // Include every attempt in that snapshot, even one recorded since the first read.
    if (pending.length) change = await get(service, team, repo, n);
    if (change.hostMarker && !change.landedSha) change = await syncDraft(host, service, team, change);
    if (change.landedSha !== undefined || change.hostClosed && change.labels.includes(HOLD_LABEL) && !change.tried.length || (change.closedMs !== undefined && change.tried.length === 0)) return { change };
    const base = await shaOf(service, team, repo, change.base);
    // Whether an earlier try landed is not known without its base.
    if (base === undefined && change.tried.length > 0) throw new GithubError(`${repo} has no branch ${change.base}`, 404);
    for (const sha of [...change.tried].reverse()) {
      if (await host.contains(service, team, repo, sha, base!)) return { change: await landed(service, team, change, sha) };
    }
    // Only after ruling out a landing can a moved base prove the old beforeOid can no longer match.
    for (const p of pending) {
      if (base && p.state === change.base && p.head !== base) await rows(service, team, (tx) => own.refused(tx, repo, n, p.kind));
    }
    if (change.closedMs !== undefined) return { change };
    const tip = await shaOf(service, team, repo, change.branch);
    if (tip === undefined) {
      // As a git host closes a pull request whose branch is deleted; never because the repo itself didn't answer.
      await host.reach(service, team, repo);
      await rows(service, team, (tx) => own.withdraw(tx, repo, n, service.clock.now()));
      await dropLand(service, team, repo, n);
      return { change: await get(service, team, repo, n) };
    }
    if (base === undefined) return { change, tip };
    const known = change.tip === tip;
    if (known && change.landing?.base === base) return { change, tip, base };
    const onBase = await host.contains(service, team, repo, tip, base);
    // It wasn't there when it was first seen: somebody put the branch itself on the base.
    if (known && onBase) return { change: await landed(service, team, change, tip) };
    if (known || onBase) return { change, tip, base };
    await rows(service, team, (tx) => own.pushed(tx, repo, n, tip));
    return { change: await get(service, team, repo, n), tip, base };
  };

  const iso = (ms: number) => new Date(ms).toISOString();
  const pullOf = async (service: Service, team: string, repo: string, n: number): Promise<Pull> => {
    const { change, tip, base } = await look(service, team, repo, n);
    const made = change.landing !== undefined && (tip === undefined || change.landing.tip === tip) ? change.landing : undefined;
    return {
      number: n,
      state: change.closedMs === undefined ? "open" : "closed",
      merged: change.landedSha !== undefined,
      draft: change.draft,
      head: { ref: change.branch, sha: made?.sha ?? tip ?? change.landing?.sha ?? change.tip ?? "", repo: { full_name: repo } },
      base: {
        ref: change.base,
        repo: { default_branch: (await kept(service, team, repo, "default_branch", DEFAULT_BRANCH_MS, async () => ({ name: await git.defaultBranch(service, team, repo) }), () => true)).name },
      },
      title: change.title,
      body: change.body,
      mergeable_state: base === undefined ? "unknown" : made?.base === base ? "clean" : "behind",
      labels: (change.hostHold ? [...change.labels, HOLD_LABEL] : change.labels).map((name) => ({ name })),
      merge_commit_sha: change.landedSha ?? null,
      ...(change.hostMergedBy && { merged_by: change.hostMergedBy }),
      created_at: iso(change.createdMs),
      closed_at: change.closedMs === undefined ? null : iso(change.closedMs),
      merged_at: change.landedSha !== undefined && change.closedMs !== undefined ? iso(change.closedMs) : null,
    };
  };

  /** The tree of the base `base` with `tip` merged into it, or that they conflict. */
  const treeOf = async (service: Service, team: string, change: OwnChange, base: string, tip: string): Promise<string | undefined> => {
    const { repo } = change;
    if (await host.contains(service, team, repo, base, tip)) return (await host.commit(service, team, repo, tip)).tree;
    const scratch = scratchBranch(change.number);
    supported(await host.createBranch(service, team, repo, scratch, base), "create a branch");
    let at = base;
    try {
      const merged = supported(await host.mergeInto(service, team, repo, scratch, tip, `Try ${changeLabel(change.number)}`), "merge into a branch");
      if (merged.kind === "conflict") return undefined;
      if (merged.kind === "merged") at = merged.sha;
      return (await host.commit(service, team, repo, at)).tree;
    } finally {
      await git.drop(service, team, repo, scratch, at).catch((error: unknown) => console.warn(`train: ${scratch} of ${repo} not deleted: ${(error as Error).message}`));
    }
  };

  const rebase = async (service: Service, team: string, repo: string, pull: Pull): Promise<BranchUpdate> => {
    const { change, tip, base } = await look(service, team, repo, pull.number);
    const at = pull.head.sha.toLowerCase();
    const made = change.landing?.tip === tip ? change.landing : undefined;
    // Ended, without its base, or pushed to since the caller read it.
    if (change.closedMs !== undefined || tip === undefined || base === undefined || (at !== tip && at !== made?.sha)) return { kind: "unknown" };
    const main = await git.defaultBranch(service, team, repo);
    if ([main, change.base, change.branch].some((ref) => ref === landBranch(change.number))) {
      throw new GithubError("A temporary branch of the train is in use as a writer or base branch", 422);
    }
    if (made?.base === base) return at === made.sha ? { kind: "current" } : { kind: "rebased", sha: made.sha };
    const tree = await treeOf(service, team, change, base, tip);
    if (tree === undefined) return { kind: "conflict" };
    if (tree === (await host.commit(service, team, repo, base)).tree) {
      if ((await shaOf(service, team, repo, change.branch)) !== tip || (await shaOf(service, team, repo, change.base)) !== base) return { kind: "unknown" };
      throw new AlreadyOnBase(change.base, at, tip);
    }
    const sha = await git.make(service, team, repo, { tree, parent: base, by: tip, message: commitMessage(change) });
    // The branch first: written down first, a commit no branch has would wait for a CI that never starts.
    const branch = landBranch(change.number);
    const before = await shaOf(service, team, repo, branch);
    await rows(service, team, (tx) => own.landRef(tx, repo, change.number, before, sha, service.clock.now()));
    await git.point(service, team, repo, branch, sha, before);
    await rows(service, team, (tx) => own.landing(tx, repo, change.number, change.base, { sha, tip, base }));
    return { kind: "rebased", sha };
  };

  // The host won't enforce the draft's reviews when fleetd writes the base ref.
  // A missing review response must not clear an existing hold.
  const findingsOf = async (service: Service, team: string, repo: string, ids: number[], regular: number[] = []) => {
    if (!ids.length) return new Map();
    const read = await host.people(service, team, repo, ids, {});
    const node = (data: unknown, id: number) => (data as { repository?: Record<string, PullNode> } | null)?.repository?.[`p${id}`];
    for (const id of ids) {
      if (regular.includes(id)) continue;
      const missing = () => new GithubUnavailable(`GitHub didn't return the reviews for ${repo}#${id}.`);
      if (read instanceof Map) {
        if (!read.has(id)) throw missing();
        continue;
      }
      const pr = node(read, id);
      // The newest review from each person wins, so prepend older pages in GitHub order.
      for (const field of ["reviews", "reviewThreads"] as const) {
        const first = pr?.[field];
        if (!Array.isArray(first?.nodes)) throw missing();
        let page = first;
        const seen = new Set<string>();
        while (page.pageInfo?.hasPreviousPage) {
          const cursor = page.pageInfo.startCursor;
          if (!cursor || seen.has(cursor)) throw missing();
          seen.add(cursor);
          const earlier = await host.people(service, team, repo, [id], field === "reviews" ? { reviews: cursor } : { threads: cursor });
          const next = node(earlier, id)?.[field];
          if (!Array.isArray(next?.nodes)) throw missing();
          first.nodes.unshift(...next.nodes);
          page = next;
        }
        if (!page.pageInfo && page.nodes!.length >= (field === "reviews" ? 100 : THREADS)) throw missing();
      }
    }
    return read instanceof Map ? read : readPeople(read, ids, {
      appPersonCommentsByPr: await loadAppPersonCommentsForPrs(service, team, repo, ids),
    });
  };

  const merge = async (service: Service, team: string, repo: string, n: number, rawSha: string): Promise<string> => {
    const sha = rawSha.toLowerCase();
    const before = await get(service, team, repo, n);
    if (!before.landing || before.landing.sha !== sha || (await shaOf(service, team, repo, before.branch)) !== before.landing.tip) {
      throw new GithubError("Head branch was modified. Review and try the merge again.", 409);
    }
    if ((await git.defaultBranch(service, team, repo)) !== before.base || (await shaOf(service, team, repo, before.base)) !== before.landing.base) throw new GithubError(BASE_MOVED, 405);
    const attempt = `advance:${randomUUID()}`;
    const { base, branch, landing } = before;
    const from = landing.base;
    // The App and repository lookup can fail without a write. Recheck the hold and record the attempt
    // together, once the next call is the mutation itself.
    const record = () => rows(service, team, async (tx) => {
      const current = await own.trying(tx, repo, n, sha, [HOLD_LABEL]);
      if (!current) {
        const now = await own.get(tx, repo, n);
        if (!now || (now.closedMs === undefined && !now.draft && !now.labels.includes(HOLD_LABEL))) throw new GithubError(BASE_MOVED, 405);
        throw new GithubError(`${changeLabel(n)} is ${now.closedMs !== undefined ? "closed" : now.draft ? "a draft" : "held"}`, 409);
      }
      if (current.base !== base || current.landing?.tip !== landing.tip) throw new GithubError(BASE_MOVED, 405);
      await own.advancing(tx, current, attempt, service.clock.now());
    });
    const beforeWrite = async () => {
      if (!(await passed(host, service, team, repo, n, base, sha))) throw new GithubError(`A status check on ${sha.slice(0, 12)} is expected.`, 405);
      if (before.hostPr) {
        const open = (await findingsOf(service, team, repo, [before.hostPr])).get(before.hostPr);
        if (open?.length) throw new DraftReview(open);
        const draft = await syncDraft(host, service, team, before);
        if (draft.landedSha || draft.hostHold) throw new GithubError("The GitHub pull request is held or merged.", 409);
      }
      await record();
    };
    try {
      await git.advance(service, team, repo, base, from, sha, { branch, tip: landing.tip }, beforeWrite);
    } catch (error) {
      // A refused mutation never reached the refs. A lost answer or server error can still be followed by a write.
      const refused = error instanceof GithubRateLimited || (error instanceof GithubError &&
        (error.code === "graphql_refused" || (error.status !== undefined && error.status >= 400 && error.status < 500)));
      if (refused) await rows(service, team, (tx) => own.refused(tx, repo, n, attempt));
      if (!(error instanceof GithubError)) throw error;
      const at = (await host.branchSha(service, team, repo, base)).toLowerCase();
      if (!(await host.contains(service, team, repo, sha, at))) {
        if ((await shaOf(service, team, repo, branch)) !== landing.tip) throw new GithubError("Head branch was modified. Review and try the merge again.", 409);
        throw at === from ? error : new GithubError(BASE_MOVED, 405);
      }
      // A refused write cannot take credit for someone else moving the ref.
      if (refused) throw error;
    }
    await landed(service, team, before, sha);
    return sha;
  };

  // A crash after GitHub accepted the update can leave the row open. Reconcile before accepting a stop.
  const stop = (service: Service, team: string, repo: string, n: number, withdraw: boolean) =>
    exclusive(service, team, repo, n, async () => {
      const { change } = await look(service, team, repo, n);
      if (change.landedSha) throw new GithubError(`${changeLabel(n)} already landed`, 409);
      await rows(service, team, async (tx) => {
        if (!(await own.canStop(tx, repo, n))) throw new GithubError(`${changeLabel(n)} may already have landed. Wait for confirmation and try again.`, 409);
        if (withdraw) await own.withdraw(tx, repo, n, service.clock.now());
        else await own.label(tx, repo, n, HOLD_LABEL, true);
      });
      if (withdraw) await dropLand(service, team, repo, n);
    });

  const files = async (service: Service, team: string, repo: string, n: number): Promise<MergeFile[] | undefined> => {
    const pull = await pullOf(service, team, repo, n);
    return await git.files(service, team, repo, pull.base.ref, pull.head.sha);
  };
  const openOwn = (service: Service, team: string, repo: string) => rows(service, team, (tx) => own.open(tx, repo));
  const all = async (service: Service, team: string, repo: string, changes: OwnChange[]) => {
    const pulls: Pull[] = [];
    for (const { number } of changes) pulls.push(await pullOf(service, team, repo, number));
    return pulls;
  };

  // A draft's labels, branch and head must never make discovery see another change.
  const unlinked = async <T extends number | { number: number }>(service: Service, team: string, repo: string, pulls: T[]) => {
    if (!pulls.length) return pulls;
    const linked = new Set((await rows(service, team, (tx) => own.drafts(tx, repo))).values());
    return pulls.filter((p) => !linked.has(typeof p === "number" ? p : p.number));
  };

  return {
    ...host,
    deleteBranch: async (service, team, repo, branch, before) => {
      if (!before) return host.deleteBranch(service, team, repo, branch);
      if (await shaOf(service, team, repo, branch) === before) await git.drop(service, team, repo, branch, before);
    },
    pull: (service, team, repo, n) => (isOwn(n) ? pullOf(service, team, repo, n) : host.pull(service, team, repo, n)),
    rebase: (service, team, repo, pull, ...rest) => (isOwn(pull.number) ? exclusive(service, team, repo, pull.number, () => rebase(service, team, repo, pull)) : host.rebase(service, team, repo, pull, ...rest)),
    merge: (service, team, repo, n, ...rest) => (isOwn(n) ? exclusive(service, team, repo, n, () => merge(service, team, repo, n, rest[0])) : host.merge(service, team, repo, n, ...rest)),
    // What is said of a change, its reviews and people's comments, is in fleetd's own rows already.
    comment: async (service, team, repo, n, ...rest) => (isOwn(n) ? (rest[1] ?? n) : await host.comment(service, team, repo, n, ...rest)),
    people: async (service, team, repo, numbers, options) => {
      const theirs = numbers.filter((n) => !isOwn(n));
      if (theirs.length === numbers.length) {
        if (options?.complete) return findingsOf(service, team, repo, numbers);
        return await host.people(service, team, repo, numbers);
      }
      const links = await rows(service, team, (tx) => own.drafts(tx, repo));
      const ids = numbers.map((n) => links.get(n) ?? n).filter((n) => !isOwn(n));
      const findings = await findingsOf(service, team, repo, ids, options?.complete ? [] : theirs);
      return new Map(numbers.map((n) => [n, findings.get(links.get(n) ?? n) ?? []]));
    },
    reviewDecision: async (service, team, repo, n) => (isOwn(n) ? undefined : await host.reviewDecision(service, team, repo, n)),
    addedFiles: async (service, team, repo, n) => {
      if (!isOwn(n)) return await host.addedFiles(service, team, repo, n);
      const changed = await files(service, team, repo, n);
      if (!changed) throw new Error(`${changeLabel(n)} changes more files than GitHub lists`);
      return changed.filter((f) => f.status === "added").map((f) => f.path);
    },
    pullFiles: (service, team, repo, n) => (isOwn(n) ? files(service, team, repo, n) : host.pullFiles(service, team, repo, n)),
    close: async (service, team, repo, n, comment) => {
      if (!isOwn(n)) return await host.close(service, team, repo, n, comment);
      await stop(service, team, repo, n, true);
    },
    pullEvents: async (service, team, repo, n, sinceMs) => (isOwn(n) ? [] : await host.pullEvents(service, team, repo, n, sinceMs)),
    holdActor: async (service, team, repo, n) => (isOwn(n) ? undefined : await host.holdActor(service, team, repo, n)),
    issueComments: async (service, team, repo, n, sinceMs) => (isOwn(n) ? [] : await host.issueComments(service, team, repo, n, sinceMs)),
    addLabel: (service, team, repo, n, name) => {
      if (!isOwn(n)) return host.addLabel(service, team, repo, n, name);
      return name.toLowerCase() === HOLD_LABEL ? stop(service, team, repo, n, false) : rows(service, team, (tx) => own.label(tx, repo, n, name, true));
    },
    removeLabel: async (service, team, repo, n, name) => {
      if (!isOwn(n)) return host.removeLabel(service, team, repo, n, name);
      if (name === HOLD_LABEL) {
        const c = await get(service, team, repo, n);
        if (c.hostHold && c.hostPr) {
          await host.removeLabel(service, team, repo, c.hostPr, name);
          await rows(service, team, async (tx) => {
            await tx`update own_changes set host_hold = false where repo = ${c.repo} and number = ${n}`;
          });
        }
      }
      await rows(service, team, (tx) => own.label(tx, repo, n, name, false));
    },
    labelledPulls: async (service, team, repo, name) => [
      ...(await unlinked(service, team, repo, await host.labelledPulls(service, team, repo, name))),
      ...(await openOwn(service, team, repo)).filter((c) => c.labels.includes(name)).map((c) => c.number),
    ],
    openPulls: async (service, team, repo) => [
      ...(await unlinked(service, team, repo, await host.openPulls(service, team, repo))),
      ...(await all(service, team, repo, await openOwn(service, team, repo))).filter((p) => p.state === "open"),
    ],
    recentPulls: async (service, team, repo) => {
      const [listed, ours] = [await host.recentPulls(service, team, repo), await rows(service, team, (tx) => own.recent(tx, repo))];
      if (ours.length === 0) return listed;
      const now = service.clock.now();
      const pulls = ours.map((c) => {
        const head = c.landing ? { ref: landBranch(c.number), sha: c.landing.sha } : { ref: c.branch, sha: c.tip ?? "" };
        return { number: c.number, draft: c.draft, created_at: iso(c.createdMs), updated_at: iso(c.closedMs ?? now), ...(c.closedMs !== undefined ? { closed_at: iso(c.closedMs) } : {}), head: { ...head, repo: { full_name: repo } } };
      });
      const recent = [...pulls.filter((p) => p.head.sha !== ""), ...await unlinked(service, team, repo, listed.pulls)];
      recent.sort((a, b) => Date.parse(b.updated_at ?? "") - Date.parse(a.updated_at ?? ""));
      return { pulls: recent.slice(0, 100), more: listed.more || ours.length >= 100 || recent.length > 100 };
    },
    pullsFrom: async (service, team, repo, branch) => [
      ...(await all(service, team, repo, await rows(service, team, (tx) => own.from(tx, repo, branch)))),
      ...(await unlinked(service, team, repo, await host.pullsFrom(service, team, repo, branch))),
    ],
    retarget: async (service, team, repo, n, base) => (isOwn(n) ? void (await rows(service, team, (tx) => own.edit(tx, repo, n, { base }))) : await host.retarget(service, team, repo, n, base)),
    editBody: async (service, team, repo, n, body) => (isOwn(n) ? void (await rows(service, team, (tx) => own.edit(tx, repo, n, { body }))) : await host.editBody(service, team, repo, n, body)),
  };
}
