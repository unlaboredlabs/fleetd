// A repository's PRs read over HTTP, in the JSON the hub's `gh` calls print (hub/prs/github.ts), so the hub's own
// readers take it as they are: a page of a repo's open or closed PRs (GraphQL, as the hub's `gh api graphql`), one
// PR in detail (GraphQL, as `gh pr view --json …`: its checks and reviews too), and a page of its changed files
// (REST). The PR views read them; so does the merge train, for a PR's head, checks and reviews.
import { isGitHubRepo, nameOf, ownerOf } from "fleetd/shared/git_host";
import { type Auth, type Github, GithubError } from "./client.ts";

/** PRs per page read from GitHub: of the first page, and of each closed one after it, which takes GitHub a fifth longer, not twice as long. */
const PAGE_SIZE = 50;
const PAGE_SIZE_ON = 100;

const CHECKS = `statusCheckRollup { contexts(first: 100) { nodes {
  __typename
  ... on CheckRun { name status conclusion detailsUrl startedAt completedAt }
  ... on StatusContext { context state targetUrl }
} } }`;
const PULL = "number title state isDraft author { login } headRefName headRefOid createdAt updatedAt mergedAt closedAt reviewDecision url";

const listQuery = (closed: boolean) => `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: ${closed ? "[CLOSED, MERGED]" : "[OPEN]"}, first: $first, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${PULL}${closed ? "" : ` commits(last: 1) { nodes { commit { ${CHECKS} } } }`} }
    }
  }
}`;

const DETAIL = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${PULL} labels(first: 100) { nodes { name } } body baseRefName additions deletions changedFiles mergeCommit { oid }
      commits(last: 1) { nodes { commit { ${CHECKS} } } }
      reviews(last: 100) { nodes { author { login } state body submittedAt commit { oid } } }
    }
  }
}`;

function ownerName(repo: string): { owner: string; name: string } {
  if (!isGitHubRepo(repo)) throw new GithubError("Expected a GitHub repository");
  return { owner: ownerOf(repo), name: nameOf(repo) };
}

/**
 * A page of the repo's open PRs (`closed` false) or of its closed and merged ones, most recently updated first:
 * `{ data: { repository: … } }` as `gh api graphql` prints it.
 */
export async function pullsPage(github: Github, auth: Auth, repo: string, closed: boolean, after?: string): Promise<unknown> {
  const data = await github.graphql(listQuery(closed), { ...ownerName(repo), first: closed && after !== undefined ? PAGE_SIZE_ON : PAGE_SIZE, ...(after !== undefined ? { after } : {}) }, auth);
  return { data };
}

/** One PR in detail, as `gh pr view --json` prints it: the head commit's checks as `statusCheckRollup`, `reviews` a list. */
export async function pullDetail(github: Github, auth: Auth, repo: string, number: number): Promise<unknown> {
  const data = (await github.graphql(DETAIL, { ...ownerName(repo), number }, auth)) as { repository?: { pullRequest?: Record<string, unknown> | null } | null } | null;
  const pull = data?.repository?.pullRequest;
  if (!pull) throw new GithubError("GitHub doesn't know this repository or PR, or the signed-in account can't see it.", 404);
  const { commits, reviews, ...rest } = pull as { commits?: { nodes?: { commit?: { statusCheckRollup?: { contexts?: { nodes?: unknown[] } } | null } }[] }; reviews?: { nodes?: unknown[] } };
  return {
    ...rest,
    statusCheckRollup: commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [],
    reviews: reviews?.nodes ?? [],
  };
}

/** Page `page` (0-based, 100 files each) of the PR's changed files, as GitHub's REST API answers it. */
export function pullFiles(github: Github, auth: Auth, repo: string, number: number, page: number): Promise<unknown> {
  if (!isGitHubRepo(repo)) throw new GithubError("Expected a GitHub repository");
  return github.rest("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page + 1}`, { auth });
}
