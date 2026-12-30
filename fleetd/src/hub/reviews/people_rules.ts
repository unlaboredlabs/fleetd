// People's reviews on GitHub as the review gate reads them, without gh or the database (people.ts reads and keeps
// them): which states are watched and how often, the query and its answer read, which findings are open and from
// whom, and the words that hold a PR on them.
import type { Change, ChangeComment, ChangeState, ChangeThread, ChangeWho, PersonRef } from "../../shared/contracts.ts";
import { gitWords } from "../../shared/git_agent.ts";
import { hostOf } from "../../shared/git_host.ts";
import { redact } from "../../shared/redact.ts";
import { clip, TRAIN_MARK } from "../train/text.ts";

/** The hidden line on the agent's review fleetd posts on a PR (post.ts): never read back as a person's. */
export const REVIEW_MARK = "<!-- fleetd:review -->";
/** Marker appended only when fleetd's GitHub App posts a comment on behalf of a signed-in person. */
export const PERSON_COMMENT_MARK = "<!-- fleetd:person ";
/** The start of a Change's `lastError` while people's reviews on GitHub hold it. */
export const peopleHold = (repo: string) => `waiting for people's reviews on ${hostOf(repo).name}: `;
export const PEOPLE_HOLD = peopleHold("");

/** The Changes whose PRs are read: in review, in the train, or back with their writer. */
export const WATCHED: ChangeState[] = ["reviewing", "ready", "rebasing", "ci", "merging", "needs_rebase", "ci_failed"];
/** How often each repo is read. */
export const POLL_MS = 60_000;
/** The read the gate takes before it calls a Change ready is at most this old. */
export const FRESH_MS = 30_000;
export const THREADS = 50;
export const COMMENTS = 20;
export const TEXT_MAX = 1500;
/** Max comment text kept in a ChangeComment (matches schema ChangeComment.text maxLength). */
export const THREAD_TEXT_MAX = 10_000;
/** Page size for GraphQL thread and comment reads (GitHub's max is 100). */
export const PR_THREADS_PAGE = 100;

/** One open finding of a person's: a review that requests changes, or an unresolved thread they started. */
export type PersonFinding = {
  kind: "changes" | "thread";
  /** Who started it. */
  by: string;
  url: string;
  /** A thread's file and line (`line` absent once the line is gone from the diff). */
  path?: string;
  line?: number;
  outdated?: boolean;
  /** The review's body, or each person's comment on the thread, oldest first. */
  said: { by: string; text: string }[];
  /** What GitHub calls the review (`review:<id>`) and each comment (`comment:<id>`): sent once each. */
  keys: string[];
  /** A thread's first comment, which a reply answers. */
  replyTo?: number | string;
  /** Where replies address the thread itself. */
  threadId?: string;
};

export type Author = { login?: unknown; __typename?: unknown } | null | undefined;

/** A bot (GitHub Apps, Dependabot, Copilot), or an account that is gone. */
export function isBot(author: Author): boolean {
  const login = typeof author?.login === "string" ? author.login : "";
  return login === "" || author?.__typename === "Bot" || login.endsWith("[bot]");
}

/** Whether `author` is a GitHub App/bot account (never a human user or deleted account), optionally matching `appSlug`. */
export function isAppAuthor(author: Author, appSlug?: string): boolean {
  const login = typeof author?.login === "string" ? author.login.trim() : "";
  if (login === "") return false;
  if (author?.__typename !== "Bot" && !login.endsWith("[bot]")) return false;
  if (appSlug === undefined || appSlug.trim() === "") return true;
  return login.toLowerCase().replace(/\[bot\]$/, "") === appSlug.trim().toLowerCase();
}

const PERSON_ID_RE = /^p_[a-z2-7]{8}$/;
const APP_PERSON_TRAILER_RE = /\r?\n\r?\n<!-- fleetd:person (\{[^\r\n]*\}) -->\s*$/;
const APP_ATTRIBUTION_HEADER_RE = /^\*\*[^*\r\n]{1,120}\*\* \(via fleetd\):\r?\n\r?\n/;

/** Safe display label for a person or agent name inside a Markdown attribution header. */
function safeAttributionName(name: string): string {
  const clean = name.replace(/[\r\n*`<>]+/g, " ").replace(/\s+/g, " ").trim();
  return clip(clean === "" ? "fleetd user" : clean, 80);
}

/**
 * Formats a signed-in person's comment when fleetd's App posts it on their behalf (they haven't connected GitHub).
 * Carries a trailing marker so fleetd's thread reader and people-review gate attribute it back to them.
 */
export function formatAppPersonComment(person: PersonRef, body: string): string {
  const cleanName = person.name.replace(/[\r\n]+/g, " ").trim() || "fleetd user";
  const safeName = safeAttributionName(cleanName);
  const payload = JSON.stringify({ personId: person.personId, name: clip(cleanName, 80) })
    .replace(/--/g, "\\u002d\\u002d")
    .replace(/>/g, "\\u003e");
  return `**${safeName}** (via fleetd):\n\n${body}\n\n${PERSON_COMMENT_MARK}${payload} -->`;
}

/**
 * Formats a non-human caller's comment posted via fleetd's App: names the caller in Markdown without the person marker,
 * so agent comments never trigger the human review gate.
 */
export function formatAgentComment(name: string, body: string): string {
  return `**${safeAttributionName(name)}** (via fleetd):\n\n${body}`;
}

/**
 * Extracts a signed-in person's attribution from a comment posted by fleetd's App.
 * Only trusts the marker when `author` is a bot/App account (never a human outsider or deleted account) and the body
 * is not an automated review/train comment.
 */
export function parseAppPersonComment(
  body: string,
  author: Author,
  appSlug?: string,
): { person: PersonRef; body: string } | undefined {
  if (ours(body) || !isAppAuthor(author, appSlug)) return undefined;
  const match = APP_PERSON_TRAILER_RE.exec(body);
  if (!match) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const { personId, name } = parsed as { personId?: unknown; name?: unknown };
  if (typeof personId !== "string" || !PERSON_ID_RE.test(personId)) return undefined;
  if (typeof name !== "string") return undefined;
  const cleanName = name.replace(/[\r\n]+/g, " ").trim();
  if (cleanName === "" || cleanName.length > 80) return undefined;
  const withoutTrailer = body.slice(0, match.index);
  const visible = withoutTrailer.replace(APP_ATTRIBUTION_HEADER_RE, "");
  return { person: { personId, name: cleanName }, body: visible };
}

/** Whom GitHub lets review the repo: its owner, its organization's members, its collaborators. */
export const REVIEWERS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** A person who reviews the repo, not a bot or a passer-by. */
export const reviewer = (n: { author?: Author; authorAssociation?: unknown }) => !isBot(n.author) && REVIEWERS.includes(text(n.authorAssociation));

/** What fleetd posted itself: the agent's review, the train's comments. */
export const ours = (body: string) => body.includes(REVIEW_MARK) || body.includes(TRAIN_MARK);

/** The query for PRs `numbers` of the repo in `$owner/$name`. */
export function peopleQuery(numbers: number[]): string {
  const prs = numbers.map((n) => `p${n}: pullRequest(number: ${Math.trunc(n)}) { ...F }`).join(" ");
  return (
    `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${prs} } } ` +
    "fragment F on PullRequest { author { login } reviews(last: 100) { nodes { databaseId state body url authorAssociation author { login __typename } } } " +
    `reviewThreads(last: ${THREADS}) { nodes { isResolved isOutdated path line originalLine ` +
    `comments(first: ${COMMENTS}) { nodes { databaseId body url authorAssociation author { login __typename } } } } } }`
  );
}

export type ReviewNode = { databaseId?: unknown; state?: unknown; body?: unknown; url?: unknown; authorAssociation?: unknown; author?: Author };
export type CommentNode = { databaseId?: unknown; body?: unknown; url?: unknown; authorAssociation?: unknown; author?: Author };
export type ThreadNode = { isResolved?: unknown; isOutdated?: unknown; path?: unknown; line?: unknown; originalLine?: unknown; comments?: { nodes?: CommentNode[] } };
export type PullNode = { author?: Author; reviews?: { nodes?: ReviewNode[] }; reviewThreads?: { nodes?: ThreadNode[] } } | null;

export const text = (v: unknown) => (typeof v === "string" ? v : "");
export const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : undefined);
export const said = (by: string, body: string) => ({ by, text: clip(redact(body.trim()), TEXT_MAX) });

/** Each PR's open findings, from the query's `data`: none for a PR GitHub didn't return. */
export function readPeople(data: unknown, numbers: number[]): Map<number, PersonFinding[]> {
  const repo = (data as { repository?: Record<string, PullNode> } | null)?.repository ?? {};
  const out = new Map<number, PersonFinding[]>();
  for (const n of numbers) out.set(n, openFindings(repo[`p${n}`] ?? null));
  return out;
}

/** A PR's open findings: each person's request for changes still standing, then their unresolved threads. */
export function openFindings(pull: PullNode): PersonFinding[] {
  const out: PersonFinding[] = [];
  // Each person's latest say, in the order GitHub gave the reviews: a review that only comments says nothing.
  const latest = new Map<string, ReviewNode>();
  for (const r of pull?.reviews?.nodes ?? []) {
    if (!r || !reviewer(r) || ours(text(r.body))) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") latest.set(text(r.author?.login), r);
  }
  for (const [by, r] of latest) {
    const id = num(r.databaseId);
    if (r.state !== "CHANGES_REQUESTED" || id === undefined) continue;
    out.push({ kind: "changes", by, url: text(r.url), said: text(r.body).trim() === "" ? [] : [said(by, text(r.body))], keys: [`review:${id}`] });
  }
  for (const t of pull?.reviewThreads?.nodes ?? []) {
    if (!t || t.isResolved !== false) continue;
    const comments = (t.comments?.nodes ?? []).filter((c): c is CommentNode => c != null);
    const first = comments[0];
    const firstActor = first ? threadCommentActor(first) : undefined;
    if (!first || !firstActor) continue;
    const people = comments.flatMap((c) => {
      const actor = threadCommentActor(c);
      return actor && num(c.databaseId) !== undefined ? [{ c, actor }] : [];
    });
    const author = text(pull?.author?.login);
    const sent = people.filter(({ c, actor }, i) => i === 0 || author === "" || actor.viaApp || text(c.author?.login) !== author);
    const line = num(t.line);
    const f: PersonFinding = {
      kind: "thread",
      by: firstActor.by,
      url: text(first.url),
      path: text(t.path),
      said: people.map(({ actor }) => said(actor.by, actor.body)),
      keys: sent.map(({ c }) => `comment:${num(c.databaseId)}`),
    };
    if (line !== undefined) f.line = line;
    else if (num(t.originalLine) !== undefined) f.line = num(t.originalLine);
    if (t.isOutdated === true || line === undefined) f.outdated = true;
    const replyTo = num(first.databaseId);
    if (replyTo !== undefined) f.replyTo = replyTo;
    out.push(f);
  }
  return out;
}

/** A human reviewer or a signed-in person who commented through fleetd's App; undefined for bots and outsiders. */
function threadCommentActor(c: CommentNode): { by: string; body: string; viaApp: boolean } | undefined {
  const raw = text(c.body);
  if (ours(raw)) return undefined;
  if (reviewer(c)) return { by: text(c.author?.login), body: raw, viaApp: false };
  const appPerson = parseAppPersonComment(raw, c.author);
  if (appPerson) return { by: appPerson.person.name, body: appPerson.body, viaApp: true };
  return undefined;
}

// --- Full PR threads and comments reader (shared with the change page, reusing the same rules) ---

export type GhPageInfo = { hasNextPage?: unknown; endCursor?: unknown };
export type GhThreadCommentNode = {
  id?: unknown;
  databaseId?: unknown;
  body?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  author?: Author;
};
export type GhReviewThreadNode = {
  id?: unknown;
  isResolved?: unknown;
  isOutdated?: unknown;
  path?: unknown;
  line?: unknown;
  originalLine?: unknown;
  startLine?: unknown;
  originalStartLine?: unknown;
  diffSide?: unknown;
  resolvedBy?: Author;
  pullRequest?: { number?: unknown; repository?: { nameWithOwner?: unknown } | null } | null;
  comments?: { pageInfo?: GhPageInfo; nodes?: (GhThreadCommentNode | null)[] };
};

const THREAD_FIELDS_FRAGMENT =
  "fragment ThreadFields on PullRequestReviewThread { id isResolved isOutdated path line originalLine startLine originalStartLine diffSide " +
  `resolvedBy { login __typename } comments(first: ${PR_THREADS_PAGE}) { pageInfo { hasNextPage endCursor } ` +
  "nodes { id databaseId body createdAt updatedAt author { login __typename } } } }";

/** First page of a PR's review threads and general PR comments in one GraphQL call. */
export function prThreadsFirstPageQuery(): string {
  return (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { " +
    `reviewThreads(first: ${PR_THREADS_PAGE}) { pageInfo { hasNextPage endCursor } nodes { ...ThreadFields } } ` +
    `comments(first: ${PR_THREADS_PAGE}) { pageInfo { hasNextPage endCursor } nodes { id databaseId body createdAt updatedAt author { login __typename } } } ` +
    `} } } ${THREAD_FIELDS_FRAGMENT}`
  );
}

/** Next page of a PR's review threads after `$after`. */
export function prReviewThreadsPageQuery(): string {
  return (
    "query($owner: String!, $name: String!, $number: Int!, $after: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { " +
    `reviewThreads(first: ${PR_THREADS_PAGE}, after: $after) { pageInfo { hasNextPage endCursor } nodes { ...ThreadFields } } ` +
    `} } } ${THREAD_FIELDS_FRAGMENT}`
  );
}

/** Next page of a PR's general issue comments after `$after`. */
export function prIssueCommentsPageQuery(): string {
  return (
    "query($owner: String!, $name: String!, $number: Int!, $after: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { " +
    `comments(first: ${PR_THREADS_PAGE}, after: $after) { pageInfo { hasNextPage endCursor } nodes { id databaseId body createdAt updatedAt author { login __typename } } } ` +
    "} } }"
  );
}

/** Next page of comments inside one review thread after `$after`. */
export function reviewThreadCommentsPageQuery(): string {
  return (
    "query($threadId: ID!, $after: String!) { node(id: $threadId) { ... on PullRequestReviewThread { " +
    `comments(first: ${PR_THREADS_PAGE}, after: $after) { pageInfo { hasNextPage endCursor } nodes { id databaseId body createdAt updatedAt author { login __typename } } } ` +
    "} } }"
  );
}

/** Reads one review thread by node id together with the repository and PR number it belongs to. */
export function reviewThreadNodeQuery(): string {
  return (
    "query($threadId: ID!) { node(id: $threadId) { __typename ... on PullRequestReviewThread { " +
    "pullRequest { number repository { nameWithOwner } } ...ThreadFields } } } " +
    THREAD_FIELDS_FRAGMENT
  );
}

/** Recent review threads on a PR, used to look up the GraphQL thread id of a newly posted line comment. */
export function recentReviewThreadsQuery(): string {
  return (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { " +
    "reviewThreads(last: 10) { nodes { ...ThreadFields } } " +
    `} } } ${THREAD_FIELDS_FRAGMENT}`
  );
}

/** GraphQL mutation to reply to an existing review thread (publishes immediately without a pending review). */
export function addReviewThreadReplyMutation(): string {
  return (
    "mutation($threadId: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) { " +
    "comment { id databaseId body createdAt updatedAt author { login __typename } } } }"
  );
}

/** GraphQL mutation to resolve or reopen a review thread, returning the updated thread. */
export function resolveReviewThreadMutation(resolved: boolean): string {
  const op = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  return `mutation($threadId: ID!) { ${op}(input: { threadId: $threadId }) { thread { ...ThreadFields } } } ${THREAD_FIELDS_FRAGMENT}`;
}

export type ThreadMapOptions = {
  /** Workspace people keyed by lowercase GitHub login. */
  peopleByLogin: ReadonlyMap<string, PersonRef>;
  /** Configured GitHub App slug, when known, to tighten App-posted person marker verification. */
  appSlug?: string;
  /** Override for `resolved.by` on a live resolve performed via the App on behalf of a person. */
  resolvedByOverride?: ChangeWho;
  /** Override for `resolved.at` on a live resolve (GitHub GraphQL has no `resolvedAt` field). */
  resolvedAtOverride?: string;
};

const positiveInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined);

function isoOf(v: unknown): string {
  if (typeof v === "string" && v.trim() !== "") {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date(0).toISOString();
}

/** Maps a GitHub actor to `ChangeWho`, matching workspace people by lowercase login when connected. */
export function changeWhoOf(author: Author, peopleByLogin: ReadonlyMap<string, PersonRef>): ChangeWho {
  const login = text(author?.login).trim();
  if (login !== "") {
    const person = peopleByLogin.get(login.toLowerCase());
    if (person) return { person };
    return { login: clip(login, 100) };
  }
  return { login: "ghost" };
}

/** Maps one GitHub comment node (review or issue comment) into a redacted `ChangeComment`; undefined if automated/invalid. */
export function mapThreadComment(node: GhThreadCommentNode | null | undefined, options: ThreadMapOptions): ChangeComment | undefined {
  if (!node) return undefined;
  const raw = text(node.body);
  if (ours(raw)) return undefined;
  const id = text(node.id).trim() || (num(node.databaseId) !== undefined ? String(num(node.databaseId)) : "");
  if (id === "") return undefined;
  const appPerson = parseAppPersonComment(raw, node.author, options.appSlug);
  const by = appPerson ? { person: appPerson.person } : changeWhoOf(node.author, options.peopleByLogin);
  const visible = appPerson ? appPerson.body : raw;
  return {
    id: clip(id, 100),
    at: isoOf(node.createdAt),
    by,
    text: clip(redact(visible), THREAD_TEXT_MAX),
  };
}

/** Maps a GitHub `PullRequestReviewThread` node (plus any paged comments) into a `ChangeThread`. */
export function mapReviewThread(
  node: GhReviewThreadNode | null | undefined,
  extraComments: readonly (GhThreadCommentNode | null)[] = [],
  options: ThreadMapOptions,
): ChangeThread | undefined {
  if (!node) return undefined;
  const id = text(node.id).trim();
  if (id === "") return undefined;
  const rawNodes = [...(node.comments?.nodes ?? []), ...extraComments].filter((c): c is GhThreadCommentNode => c != null);
  const comments = rawNodes
    .map((c) => mapThreadComment(c, options))
    .filter((c): c is ChangeComment => c !== undefined);
  if (comments.length === 0) return undefined;
  comments.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  const path = text(node.path).trim();
  const currentLine = positiveInt(node.line);
  const line = currentLine ?? positiveInt(node.originalLine);
  const rawStart = currentLine !== undefined ? positiveInt(node.startLine) : (positiveInt(node.originalStartLine) ?? positiveInt(node.startLine));
  const side = node.diffSide === "LEFT" ? "old" : node.diffSide === "RIGHT" ? "new" : undefined;
  const outdated = node.isOutdated === true || (path !== "" && currentLine === undefined);

  const thread: ChangeThread = { id: clip(id, 100), comments };
  if (path !== "") thread.path = clip(path, 1000);
  if (line !== undefined) thread.line = line;
  if (line !== undefined && rawStart !== undefined && rawStart < line) thread.startLine = rawStart;
  if (side !== undefined) thread.side = side;
  if (outdated) thread.outdated = true;
  if (node.isResolved === true) {
    let latest = comments.at(-1)!.at;
    for (const c of rawNodes) {
      const stamp = isoOf(c.updatedAt ?? c.createdAt);
      if (stamp > latest) latest = stamp;
    }
    thread.resolved = {
      at: options.resolvedAtOverride ?? latest,
      by: options.resolvedByOverride ?? changeWhoOf(node.resolvedBy, options.peopleByLogin),
    };
  }
  return thread;
}

/** Maps a GitHub general PR (issue) comment into a whole-change `ChangeThread`. */
export function mapIssueComment(node: GhThreadCommentNode | null | undefined, options: ThreadMapOptions): ChangeThread | undefined {
  const comment = mapThreadComment(node, options);
  if (!comment) return undefined;
  return { id: comment.id, comments: [comment] };
}

/** Combines review threads and general PR comments into `ChangeThread[]`, oldest first. */
export function mapChangeThreads(
  reviewThreads: readonly { node: GhReviewThreadNode; extraComments?: readonly (GhThreadCommentNode | null)[] }[],
  issueComments: readonly (GhThreadCommentNode | null)[],
  options: ThreadMapOptions,
): ChangeThread[] {
  const out: ChangeThread[] = [];
  for (const item of reviewThreads) {
    const mapped = mapReviewThread(item.node, item.extraComments ?? [], options);
    if (mapped) out.push(mapped);
  }
  for (const c of issueComments) {
    const mapped = mapIssueComment(c, options);
    if (mapped) out.push(mapped);
  }
  out.sort((a, b) => {
    const atA = a.comments[0]!.at;
    const atB = b.comments[0]!.at;
    return atA < atB ? -1 : atA > atB ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

/** "@ana requested changes; 2 unresolved threads (@ana, @ben)". */
export function holdWhy(findings: PersonFinding[]): string {
  const asked = [...new Set(findings.filter((f) => f.kind === "changes").map((f) => `@${f.by}`))];
  const threads = findings.filter((f) => f.kind === "thread");
  const parts: string[] = [];
  if (asked.length > 0) parts.push(`${asked.join(", ")} requested changes`);
  if (threads.length > 0) {
    const who = [...new Set(threads.map((f) => `@${f.by}`))].join(", ");
    parts.push(`${threads.length} unresolved review ${threads.length === 1 ? "thread" : "threads"} (${who})`);
  }
  return parts.join("; ");
}

/** Where a finding is, as a reviewer names it. */
export function where(f: PersonFinding): string {
  if (f.kind === "changes") return "the whole PR";
  const at = f.line === undefined ? f.path ?? "" : `${f.path}:${f.line}`;
  return f.outdated ? `${at} (outdated: the line changed since)` : at;
}

export const replyId = (finding: PersonFinding) => finding.threadId ?? finding.replyTo?.toString();

/** The findings as the writer gets them: each with where it is, who said it, what they said, and how to answer. */
export function findingsText(change: Change, findings: PersonFinding[]): string {
  const host = hostOf(change.repo);
  const { name } = gitWords(host.id);
  const blocks = findings.map((f) => {
    const head = `- ${where(f)}, ${f.kind === "changes" ? `@${f.by} requested changes` : `thread by @${f.by}`} (blocking) ${f.url}`;
    const lines = f.said.map((s) => `  @${s.by}: ${s.text.split("\n").join("\n    ")}`);
    if (host.id !== "github") {
      const id = replyId(f);
      lines.push(`  Reply with pull_request action comment, url ${change.prUrl}${id ? `, replyTo ${JSON.stringify(id)}` : ""} and body.`);
    } else if (f.kind === "thread" && f.replyTo !== undefined) {
      lines.push(`  Reply: gh api repos/${change.repo}/pulls/${change.prNumber}/comments/${f.replyTo}/replies -f body='…'`);
    }
    if (host.id === "github" && f.kind === "changes") lines.push(`  Reply: gh pr comment ${change.prNumber} --repo ${change.repo} --body '…'`);
    return [head, ...lines].join("\n");
  });
  return (
    `People reviewed it on ${name}; each of these is a blocking finding:\n\n${blocks.join("\n\n")}\n\n` +
    `Fix each one and push, then answer it on ${name}: reply on its thread (or on the PR, for a review) saying what ` +
    "you changed, or why you didn't. Never resolve a person's thread or dismiss their review: the merge waits until " +
    "they resolve it, approve, or dismiss it themselves. `review_read` lists what is still open."
  );
}

// --- what each read found, kept per PR ---
