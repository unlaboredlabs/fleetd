// The GitHub side of change threads and comments: reads a pull request's review threads and general comments into
// `ChangeThread[]` (with cursor paging), posts general / line / range / reply comments (as the signed-in person when
// their GitHub account is connected, else as fleetd's App naming them), and resolves or reopens review threads.
//
// Reuses `fleetd/hub/reviews/people_rules` for every GraphQL query, comment attribution marker, redaction and shape
// mapping so there is one GitHub thread reader across the merge train and the change page.
import type { ChangeComment, ChangeThread, ChangeWho, PersonRef } from "fleetd/contracts";
import {
  addReviewThreadReplyMutation,
  changeWhoOf,
  formatAgentComment,
  formatAppPersonComment,
  type GhPageInfo,
  type GhReviewThreadNode,
  type GhThreadCommentNode,
  mapChangeThreads,
  mapIssueComment,
  mapReviewThread,
  mapThreadComment,
  prIssueCommentsPageQuery,
  prReviewThreadsPageQuery,
  prThreadsFirstPageQuery,
  recentReviewThreadsQuery,
  resolveReviewThreadMutation,
  reviewThreadCommentsPageQuery,
  reviewThreadNodeQuery,
  type ThreadMapOptions,
} from "fleetd/hub/reviews/people_rules";
import { isoMs } from "fleetd/hub/store/time";
import { clip } from "fleetd/hub/train/text";
import { ToolError } from "fleetd/shared/errors";
import { hostOf, isGitHubRepo, nameOf, ownerOf } from "fleetd/shared/git_host";
import { isHuman, type Caller, type Service } from "../area.ts";
import { type Deps, reposTokenOrLimit } from "../github/app.ts";
import { GithubError, rateLimitedUntil, unanswered } from "../github/client.ts";
import { DEPS } from "../github/deps.ts";
import { NoLogin, repoClient } from "../github/index.ts";
import type { At } from "../github/login.ts";
import { account, userToken } from "../github/people.ts";
import { settingsPath } from "../settings_path.ts";
import type { ChangeThreadsBackend, CommentRequest, CommentResult } from "./threads.ts";

/** Safety cap on outer GraphQL pages (reviewThreads or general issue comments): 20 × 100 = 2,000 items. */
const MAX_OUTER_PAGES = 20;
/** Safety cap on inner GraphQL pages (comments inside one review thread): 10 × 100 = 1,000 comments. */
const MAX_INNER_PAGES = 10;

const notInstalled = (repo: string) =>
  `The workspace's GitHub App isn't installed on ${repo}: an admin installs it there (${settingsPath("Connections")}).`;

/** Ensures `repo` is a valid GitHub `owner/name` before any token lookup or API request. */
function assertGitHubRepo(repo: string): { owner: string; name: string } {
  const host = hostOf(repo);
  if (host.id !== "github") {
    throw new ToolError("invalid", `fleetd isn't connected to ${host.name}, so it can't reach ${repo}.`, "Use a repository on GitHub.");
  }
  if (!isGitHubRepo(repo)) {
    throw new ToolError("invalid", `${repo} is not a valid GitHub repository.`, "Pass owner/name.");
  }
  return { owner: ownerOf(repo), name: nameOf(repo) };
}

/** Converts a GitHub client error into a plain `ToolError` without ever exposing a token. */
function toToolError(error: unknown, repo: string, number: number): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof NoLogin) return new ToolError("failed", error.shown);
  if (error instanceof GithubError) {
    if (error.status === 404) {
      return new ToolError("not_found", `GitHub doesn't know ${repo}#${number}, or the account can't see it.`);
    }
    if (rateLimitedUntil(error) !== undefined || /rate limit/i.test(error.message)) {
      return new ToolError("failed", "GitHub's rate limit is reached; try again in a minute.");
    }
    if (error.status === 422) {
      return new ToolError("invalid", clip(error.message, 300));
    }
    if (error.status === 401 || error.status === 403) {
      return new ToolError("failed", `GitHub refused access to ${repo}#${number}: ${clip(error.message, 250)}`);
    }
    if (unanswered(error)) {
      return new ToolError("failed", `GitHub couldn't be reached for ${repo}#${number}; try again in a moment.`);
    }
    return new ToolError("failed", clip(error.message, 300));
  }
  return new ToolError("failed", `GitHub couldn't be read for ${repo}#${number}; try again in a moment.`);
}

/** Acquires fleetd's App (or self-hosted login) client for `repo`, failing plainly on refusal, outage or rate limit. */
async function appClient(deps: Deps, service: Service, team: string, repo: string, number: number): Promise<At> {
  assertGitHubRepo(repo);
  let minted: Awaited<ReturnType<typeof reposTokenOrLimit>>;
  try {
    minted = await reposTokenOrLimit(deps, service, team, [repo]);
  } catch (error) {
    throw toToolError(error, repo, number);
  }
  const { login } = deps;
  if (!login && !minted) {
    if (!deps.app) throw new ToolError("failed", notInstalled(repo));
    throw new ToolError("failed", "GitHub couldn't be read right now; try again in a moment.");
  }
  if (!login && minted && "refused" in minted) {
    throw new ToolError("failed", notInstalled(repo));
  }
  const as = (token: string) => repoClient(service, team, repo, token, deps);
  const app = minted && "token" in minted ? as(minted.token) : undefined;
  try {
    return login ? await login.over(app, as) : app!;
  } catch (error) {
    throw toToolError(error, repo, number);
  }
}

/**
 * Picks the GitHub client for a write by `caller`:
 * - A signed-in human with an active GitHub connection uses their own user token (and never anyone else's).
 * - Otherwise (not connected, lapsed, or non-human caller), uses fleetd's App client.
 */
async function actorClient(
  deps: Deps,
  service: Service,
  team: string,
  repo: string,
  number: number,
  caller: Caller,
): Promise<{ at: At; asPerson: boolean }> {
  assertGitHubRepo(repo);
  if (isHuman(caller) && caller.person) {
    const personId = caller.person.personId;
    const acct = await service.db.transaction(team, (tx) => account(tx, personId));
    if (acct && acct.lapsed !== true) {
      let got: Awaited<ReturnType<typeof userToken>>;
      try {
        got = await userToken(deps, service, team, personId);
      } catch (error) {
        // If refresh just marked the person's connection lapsed, fall back to fleetd's App naming them;
        // transient OAuth outages fail plainly rather than silently switching identities.
        const after = await service.db.transaction(team, (tx) => account(tx, personId)).catch(() => undefined);
        if (after?.lapsed === true) {
          return { at: await appClient(deps, service, team, repo, number), asPerson: false };
        }
        throw toToolError(error, repo, number);
      }
      if (got) {
        return { at: repoClient(service, team, repo, got.token, deps), asPerson: true };
      }
    }
  }
  return { at: await appClient(deps, service, team, repo, number), asPerson: false };
}

/** Loads active workspace people keyed by their lowercase connected GitHub login (RLS-scoped to `team`). */
async function loadPeopleByLogin(service: Service, team: string): Promise<Map<string, PersonRef>> {
  const rows = await service.db.transaction(team, (tx) => tx<{ person_id: string; name: string; login: string | null }[]>`
    select g.person_id, p.name, g.data->>'login' as login
    from github_accounts g
    join people p on p.team_id = g.team_id and p.person_id = g.person_id
    where p.removed_ms is null`);
  const map = new Map<string, PersonRef>();
  for (const row of rows) {
    if (typeof row.login === "string" && row.login.trim() !== "") {
      map.set(row.login.trim().toLowerCase(), { personId: row.person_id, name: row.name });
    }
  }
  return map;
}

/** Validates and extracts the next cursor from a GraphQL `pageInfo`, or undefined when there are no more pages. */
function nextCursor(pageInfo: GhPageInfo | undefined, seen: Set<string>): string | undefined {
  if (pageInfo?.hasNextPage !== true) return undefined;
  const cursor = typeof pageInfo.endCursor === "string" && pageInfo.endCursor !== "" ? pageInfo.endCursor : undefined;
  if (!cursor || seen.has(cursor)) {
    throw new ToolError("failed", "GitHub returned an incomplete page cursor while reading threads.");
  }
  seen.add(cursor);
  return cursor;
}

/** Pages remaining comments on a single review thread when its first page had `hasNextPage: true`. */
async function pageInnerComments(at: At, thread: GhReviewThreadNode): Promise<(GhThreadCommentNode | null)[]> {
  const threadId = typeof thread.id === "string" ? thread.id : "";
  if (threadId === "") return [];
  const seen = new Set<string>();
  let after = nextCursor(thread.comments?.pageInfo, seen);
  const extra: (GhThreadCommentNode | null)[] = [];
  for (let page = 1; after !== undefined && page < MAX_INNER_PAGES; page++) {
    const data = (await at.github.graphql(reviewThreadCommentsPageQuery(), { threadId, after }, at.auth)) as {
      node?: { comments?: { pageInfo?: GhPageInfo; nodes?: (GhThreadCommentNode | null)[] } } | null;
    } | null;
    const conn = data?.node?.comments;
    if (!conn || !Array.isArray(conn.nodes)) {
      throw new ToolError("failed", "GitHub answered in an unexpected shape while paging thread comments.");
    }
    extra.push(...conn.nodes);
    after = nextCursor(conn.pageInfo, seen);
  }
  return extra;
}

type ThreadNodeResponse = {
  node?: (GhReviewThreadNode & { __typename?: unknown }) | null;
};

/**
 * Verifies that GraphQL node `threadId` is a `PullRequestReviewThread` belonging to `(repo, number)`.
 * Guards against cross-repo and cross-PR mutations (especially when acting with a person's user token).
 */
async function readOwnedReviewThread(at: At, repo: string, number: number, threadId: string): Promise<GhReviewThreadNode> {
  const data = (await at.github.graphql(reviewThreadNodeQuery(), { threadId }, at.auth)) as ThreadNodeResponse | null;
  const node = data?.node;
  if (!node) {
    throw new ToolError("not_found", `Thread ${threadId} was not found on ${repo}#${number}.`);
  }
  if (node.__typename === "IssueComment") {
    throw new ToolError("invalid", "General pull request comments are not review threads and cannot be replied to or resolved as threads.");
  }
  if (node.__typename !== undefined && node.__typename !== "PullRequestReviewThread") {
    throw new ToolError("not_found", `Thread ${threadId} was not found on ${repo}#${number}.`);
  }
  const pr = node.pullRequest;
  const ownerRepo = typeof pr?.repository?.nameWithOwner === "string" ? pr.repository.nameWithOwner : "";
  const prNum = typeof pr?.number === "number" ? pr.number : undefined;
  if (!pr || prNum !== number || ownerRepo.toLowerCase() !== repo.toLowerCase()) {
    throw new ToolError("not_found", `Thread ${threadId} was not found on ${repo}#${number}.`);
  }
  return node;
}

/** Converts a REST comment payload (issue comment or pull review comment) into `GhThreadCommentNode`. */
function restCommentNode(raw: unknown): GhThreadCommentNode {
  const c = (raw && typeof raw === "object" ? raw : {}) as {
    id?: unknown;
    node_id?: unknown;
    body?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
    user?: { login?: unknown; type?: unknown } | null;
  };
  return {
    id: typeof c.node_id === "string" && c.node_id !== "" ? c.node_id : (typeof c.id === "number" ? String(c.id) : ""),
    databaseId: typeof c.id === "number" ? c.id : undefined,
    body: typeof c.body === "string" ? c.body : "",
    createdAt: typeof c.created_at === "string" ? c.created_at : "",
    updatedAt: typeof c.updated_at === "string" ? c.updated_at : undefined,
    author: c.user
      ? { login: c.user.login, __typename: c.user.type === "Bot" ? "Bot" : "User" }
      : null,
  };
}

function formatBodyForCaller(caller: Caller, asPerson: boolean, text: string): string {
  if (asPerson) return text;
  if (isHuman(caller) && caller.person) return formatAppPersonComment(caller.person, text);
  return formatAgentComment(caller.name || "fleetd", text);
}

/** GitHub-backed implementation of `ChangeThreadsBackend` for pull requests. */
export function githubThreads(deps: Deps = DEPS): ChangeThreadsBackend {
  const appSlug = deps.app?.slug;

  return {
    async list(service, team, repo, number): Promise<ChangeThread[]> {
      const { owner, name } = assertGitHubRepo(repo);
      const at = await appClient(deps, service, team, repo, number);
      const peopleByLogin = await loadPeopleByLogin(service, team);
      const options: ThreadMapOptions = { peopleByLogin, ...(appSlug ? { appSlug } : {}) };

      try {
        const first = (await at.github.graphql(prThreadsFirstPageQuery(), { owner, name, number }, at.auth)) as {
          repository?: {
            pullRequest?: {
              reviewThreads?: { pageInfo?: GhPageInfo; nodes?: (GhReviewThreadNode | null)[] } | null;
              comments?: { pageInfo?: GhPageInfo; nodes?: (GhThreadCommentNode | null)[] } | null;
            } | null;
          } | null;
        } | null;
        const pr = first?.repository?.pullRequest;
        if (!pr) {
          throw new ToolError("not_found", `GitHub doesn't know ${repo}#${number}, or the account can't see it.`);
        }
        if (!pr.reviewThreads || !Array.isArray(pr.reviewThreads.nodes) || !pr.comments || !Array.isArray(pr.comments.nodes)) {
          throw new ToolError("failed", `GitHub didn't return the threads for ${repo}#${number}.`);
        }

        const rawThreads: GhReviewThreadNode[] = pr.reviewThreads.nodes.filter((t): t is GhReviewThreadNode => t != null);
        const threadCursors = new Set<string>();
        let threadAfter = nextCursor(pr.reviewThreads.pageInfo, threadCursors);
        for (let page = 1; threadAfter !== undefined && page < MAX_OUTER_PAGES; page++) {
          const next = (await at.github.graphql(prReviewThreadsPageQuery(), { owner, name, number, after: threadAfter }, at.auth)) as {
            repository?: { pullRequest?: { reviewThreads?: { pageInfo?: GhPageInfo; nodes?: (GhReviewThreadNode | null)[] } | null } | null } | null;
          } | null;
          const conn = next?.repository?.pullRequest?.reviewThreads;
          if (!conn || !Array.isArray(conn.nodes)) {
            throw new ToolError("failed", `GitHub didn't return the next page of review threads for ${repo}#${number}.`);
          }
          for (const node of conn.nodes) if (node != null) rawThreads.push(node);
          threadAfter = nextCursor(conn.pageInfo, threadCursors);
        }

        const rawIssueComments: (GhThreadCommentNode | null)[] = [...pr.comments.nodes];
        const issueCursors = new Set<string>();
        let issueAfter = nextCursor(pr.comments.pageInfo, issueCursors);
        for (let page = 1; issueAfter !== undefined && page < MAX_OUTER_PAGES; page++) {
          const next = (await at.github.graphql(prIssueCommentsPageQuery(), { owner, name, number, after: issueAfter }, at.auth)) as {
            repository?: { pullRequest?: { comments?: { pageInfo?: GhPageInfo; nodes?: (GhThreadCommentNode | null)[] } | null } | null } | null;
          } | null;
          const conn = next?.repository?.pullRequest?.comments;
          if (!conn || !Array.isArray(conn.nodes)) {
            throw new ToolError("failed", `GitHub didn't return the next page of comments for ${repo}#${number}.`);
          }
          rawIssueComments.push(...conn.nodes);
          issueAfter = nextCursor(conn.pageInfo, issueCursors);
        }

        const threadsWithExtras: { node: GhReviewThreadNode; extraComments: (GhThreadCommentNode | null)[] }[] = [];
        for (const node of rawThreads) {
          const extraComments = node.comments?.pageInfo?.hasNextPage === true ? await pageInnerComments(at, node) : [];
          threadsWithExtras.push({ node, extraComments });
        }

        return mapChangeThreads(threadsWithExtras, rawIssueComments, options);
      } catch (error) {
        throw toToolError(error, repo, number);
      }
    },

    async comment(service, team, repo, number, caller, input: CommentRequest): Promise<CommentResult> {
      const { owner, name } = assertGitHubRepo(repo);
      const { at, asPerson } = await actorClient(deps, service, team, repo, number, caller);
      const peopleByLogin = await loadPeopleByLogin(service, team);
      const options: ThreadMapOptions = { peopleByLogin, ...(appSlug ? { appSlug } : {}) };
      const body = formatBodyForCaller(caller, asPerson, input.text);

      try {
        // 1. Reply in an existing review thread.
        if (input.replyTo !== undefined) {
          await readOwnedReviewThread(at, repo, number, input.replyTo);
          const replyData = (await at.github.graphql(addReviewThreadReplyMutation(), { threadId: input.replyTo, body }, at.auth)) as {
            addPullRequestReviewThreadReply?: { comment?: GhThreadCommentNode | null } | null;
          } | null;
          const replyNode = replyData?.addPullRequestReviewThreadReply?.comment;
          const comment = mapThreadComment(replyNode, options);
          if (!comment) {
            throw new ToolError("failed", `GitHub didn't return the reply posted on ${repo}#${number}.`);
          }
          // Re-read the thread so the caller receives the full, up-to-date thread with all comments.
          try {
            const refreshed = await readOwnedReviewThread(at, repo, number, input.replyTo);
            const extra = refreshed.comments?.pageInfo?.hasNextPage === true ? await pageInnerComments(at, refreshed) : [];
            const mapped = mapReviewThread(refreshed, extra, options);
            if (mapped) {
              const found = mapped.comments.find((c) => c.id === comment.id) ?? comment;
              return { thread: mapped, comment: found };
            }
          } catch {
            // The reply already succeeded on GitHub; fall back gracefully rather than failing and risking a duplicate retry.
          }
          return { thread: { id: clip(input.replyTo, 100), comments: [comment] }, comment };
        }

        // 2. Comment on a specific diff line or multi-line range.
        if (input.path !== undefined && input.line !== undefined) {
          const pull = (await at.github.rest("GET", `/repos/${repo}/pulls/${number}`, { auth: at.auth })) as {
            head?: { sha?: unknown } | null;
          } | null;
          const commitId = typeof pull?.head?.sha === "string" && pull.head.sha.trim() !== "" ? pull.head.sha : undefined;
          if (!commitId) {
            throw new ToolError("failed", `GitHub didn't report the head commit of ${repo}#${number}.`);
          }
          const ghSide = input.side === "old" ? "LEFT" : "RIGHT";
          const payload: Record<string, unknown> = {
            body,
            commit_id: commitId,
            path: input.path,
            line: input.line,
            side: ghSide,
          };
          if (input.startLine !== undefined && input.startLine !== input.line) {
            payload.start_line = input.startLine;
            payload.start_side = ghSide;
          }
          const createdRaw = await at.github.rest("POST", `/repos/${repo}/pulls/${number}/comments`, { auth: at.auth, body: payload });
          const createdNode = restCommentNode(createdRaw);
          const createdDbId = typeof createdNode.databaseId === "number" ? createdNode.databaseId : undefined;
          const createdComment = mapThreadComment(createdNode, options);
          if (!createdComment) {
            throw new ToolError("failed", `GitHub didn't return the line comment posted on ${repo}#${number}.`);
          }
          // Look up the real GraphQL `PullRequestReviewThread` node id so replies and resolve work immediately.
          try {
            const recent = (await at.github.graphql(recentReviewThreadsQuery(), { owner, name, number }, at.auth)) as {
              repository?: { pullRequest?: { reviewThreads?: { nodes?: (GhReviewThreadNode | null)[] } | null } | null } | null;
            } | null;
            const match = (recent?.repository?.pullRequest?.reviewThreads?.nodes ?? []).find((t) =>
              (t?.comments?.nodes ?? []).some(
                (c) =>
                  c != null &&
                  ((createdDbId !== undefined && c.databaseId === createdDbId) ||
                    (typeof c.id === "string" && c.id === createdComment.id)),
              ),
            );
            if (match) {
              const mapped = mapReviewThread(match, [], options);
              if (mapped) {
                const found = mapped.comments.find((c) => c.id === createdComment.id) ?? mapped.comments.at(-1) ?? createdComment;
                return { thread: mapped, comment: found };
              }
            }
          } catch {
            // The line comment already posted on GitHub; return the REST-derived thread rather than throwing.
          }
          const fallbackThread: ChangeThread = {
            id: createdComment.id,
            path: clip(input.path, 1000),
            line: input.line,
            ...(input.startLine !== undefined && input.startLine < input.line ? { startLine: input.startLine } : {}),
            side: input.side ?? "new",
            comments: [createdComment],
          };
          return { thread: fallbackThread, comment: createdComment };
        }

        // 3. General comment on the whole pull request (GitHub Issues comments API).
        const createdRaw = await at.github.rest("POST", `/repos/${repo}/issues/${number}/comments`, { auth: at.auth, body: { body } });
        const createdNode = restCommentNode(createdRaw);
        const thread = mapIssueComment(createdNode, options);
        if (!thread || thread.comments.length === 0) {
          throw new ToolError("failed", `GitHub didn't return the comment posted on ${repo}#${number}.`);
        }
        return { thread, comment: thread.comments[0]! };
      } catch (error) {
        throw toToolError(error, repo, number);
      }
    },

    async resolve(service, team, repo, number, caller, threadId, resolved): Promise<ChangeThread> {
      assertGitHubRepo(repo);
      const { at, asPerson } = await actorClient(deps, service, team, repo, number, caller);
      const peopleByLogin = await loadPeopleByLogin(service, team);
      const callerWho: ChangeWho | undefined = isHuman(caller) && caller.person ? { person: caller.person } : undefined;
      const options: ThreadMapOptions = {
        peopleByLogin,
        ...(appSlug ? { appSlug } : {}),
        ...(resolved ? { resolvedAtOverride: isoMs(service.clock.now()) } : {}),
        ...(resolved && !asPerson && callerWho ? { resolvedByOverride: callerWho } : {}),
      };

      try {
        await readOwnedReviewThread(at, repo, number, threadId);
        const data = (await at.github.graphql(resolveReviewThreadMutation(resolved), { threadId }, at.auth)) as {
          resolveReviewThread?: { thread?: GhReviewThreadNode | null } | null;
          unresolveReviewThread?: { thread?: GhReviewThreadNode | null } | null;
        } | null;
        const node = resolved ? data?.resolveReviewThread?.thread : data?.unresolveReviewThread?.thread;
        if (!node) {
          throw new ToolError("failed", `GitHub didn't return the updated thread on ${repo}#${number}.`);
        }
        const extra = node.comments?.pageInfo?.hasNextPage === true ? await pageInnerComments(at, node) : [];
        const mapped = mapReviewThread(node, extra, options);
        if (!mapped) {
          throw new ToolError("failed", `GitHub returned an invalid thread shape for ${repo}#${number}.`);
        }
        // If GitHub returned resolvedBy without a login when resolved by the person, fill from callerWho cleanly.
        if (resolved && mapped.resolved && mapped.resolved.by.login === "ghost" && callerWho) {
          mapped.resolved = { ...mapped.resolved, by: callerWho };
        }
        return mapped;
      } catch (error) {
        throw toToolError(error, repo, number);
      }
    },
  };
}

export { changeWhoOf };
