// People's reviews on GitHub as the review gate reads them, without gh or the database (people.ts reads and keeps
// them): which states are watched and how often, the query and its answer read, which findings are open and from
// whom, and the words that hold a PR on them.
import type { Change, ChangeComment, ChangeState, ChangeThread, ChangeWho, PersonRef } from "../../shared/contracts.ts";
import { gitWords } from "../../shared/git_agent.ts";
import { changeLabel, hostOf, isOwn } from "../../shared/git_host.ts";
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

/** Whether `author` is the configured GitHub App (`appSlug` is required so unrelated bots never match). */
export function isAppAuthor(author: Author, appSlug?: string): boolean {
  const slug = appSlug?.trim().toLowerCase() ?? "";
  if (slug === "") return false;
  const login = typeof author?.login === "string" ? author.login.trim() : "";
  if (login === "") return false;
  if (author?.__typename !== "Bot" && !login.endsWith("[bot]")) return false;
  return login.toLowerCase().replace(/\[bot\]$/, "") === slug;
}

const PERSON_ID_RE = /^p_[a-z2-7]{8}$/;
const APP_PERSON_TRAILER_RE = /\r?\n\r?\n<!-- fleetd:person (\{[^\r\n]*\}) -->\s*$/;
const APP_ATTRIBUTION_HEADER_RE = /^\*\*([^*\r\n]{1,120})\*\* \(via fleetd\):\r?\n\r?\n/;
const AUTOMATED_TRAILER_RE = /(?:^|\r?\n)<!-- fleetd:(?:review|train) -->\s*$/;

/** Neutralizes any literal person-attribution marker inside untrusted or copied comment text. */
function neutralizePersonMarker(body: string): string {
  return body.replace(/<!--\s*fleetd:person\b/gi, "<!-- fleetd-quoted:person");
}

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
  return `**${safeName}** (via fleetd):\n\n${neutralizePersonMarker(body)}\n\n${PERSON_COMMENT_MARK}${payload} -->`;
}

/**
 * Formats a non-human caller's comment posted via fleetd's App: names the caller in Markdown without the person marker,
 * neutralizing any copied person markers so agent comments never trigger the human review gate.
 */
export function formatAgentComment(name: string, body: string): string {
  return `**${safeAttributionName(name)}** (via fleetd):\n\n${neutralizePersonMarker(body)}`;
}

/** Strips fleetd's App attribution header and person-marker trailer from a known fleetd-posted human comment. */
export function stripAppPersonFraming(body: string, personName: string): string {
  const trailer = APP_PERSON_TRAILER_RE.exec(body);
  const withoutTrailer = trailer ? body.slice(0, trailer.index) : body;
  const header = APP_ATTRIBUTION_HEADER_RE.exec(withoutTrailer);
  if (header && header[1] === safeAttributionName(personName)) {
    return withoutTrailer.slice(header[0].length);
  }
  return withoutTrailer;
}

/**
 * Extracts a signed-in person's attribution from a comment posted by fleetd's configured GitHub App (`appSlug`).
 * Requires a matching `appSlug` (never accepts arbitrary bots or human outsiders) and a matching attribution header
 * so an agent wrapping or quoting another comment cannot spoof a person.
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
  const header = APP_ATTRIBUTION_HEADER_RE.exec(withoutTrailer);
  if (!header || header[1] !== safeAttributionName(cleanName)) return undefined;
  const visible = withoutTrailer.slice(header[0].length);
  return { person: { personId, name: cleanName }, body: visible };
}

/** Whom GitHub lets review the repo: its owner, its organization's members, its collaborators. */
export const REVIEWERS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** A person who reviews the repo, not a bot or a passer-by. */
export const reviewer = (n: { author?: Author; authorAssociation?: unknown }) => !isBot(n.author) && REVIEWERS.includes(text(n.authorAssociation));

/** Whether `body` ends with a standalone fleetd automated review/train marker (never inline prose, fenced code, or a via-fleetd comment). */
export function ours(body: string): boolean {
  if (APP_ATTRIBUTION_HEADER_RE.test(body)) return false;
  const match = AUTOMATED_TRAILER_RE.exec(body);
  if (!match) return false;
  // Ignore markers inside an unclosed fenced code block.
  const before = body.slice(0, match.index);
  const fences = before.match(/^[ \t]*(?:```|~~~)/gm);
  if (fences && fences.length % 2 === 1) return false;
  return true;
}

/** The query for PRs `numbers` of the repo in `$owner/$name`. */
export function peopleQuery(numbers: number[], paged = false): string {
  const variables = paged ? ", $reviews: String, $threads: String" : "";
  const page = (cursor: string) => paged ? `, before: $${cursor}) { pageInfo { hasPreviousPage startCursor }` : ") {";
  const prs = numbers.map((n) => `p${n}: pullRequest(number: ${Math.trunc(n)}) { ...F }`).join(" ");
  return (
    `query($owner: String!, $name: String!${variables}) { repository(owner: $owner, name: $name) { ${prs} } } ` +
    `fragment F on PullRequest { author { login } reviews(last: 100${page("reviews")} nodes { databaseId state body url authorAssociation author { login __typename } } } ` +
    `reviewThreads(last: ${THREADS}${page("threads")} nodes { isResolved isOutdated path line originalLine ` +
    `comments(first: ${COMMENTS}) { nodes { databaseId body url authorAssociation author { login __typename } } } } } }`
  );
}

export type ReviewNode = { databaseId?: unknown; state?: unknown; body?: unknown; url?: unknown; authorAssociation?: unknown; author?: Author };
export type CommentNode = { id?: unknown; databaseId?: unknown; body?: unknown; url?: unknown; authorAssociation?: unknown; author?: Author };
export type ThreadNode = { isResolved?: unknown; isOutdated?: unknown; path?: unknown; line?: unknown; originalLine?: unknown; comments?: { nodes?: CommentNode[] } };
type PeoplePage<T> = { nodes?: T[]; pageInfo?: { hasPreviousPage: boolean; startCursor?: string } };
export type PullNode = { author?: Author; reviews?: PeoplePage<ReviewNode>; reviewThreads?: PeoplePage<ThreadNode> } | null;

export type OpenFindingsOptions = {
  /** Configured GitHub App slug, when known. Without `appPersonComments` or `appSlug`, bot comments are never attributed to a person. */
  appSlug?: string;
  /** Recorded fleetd-posted human App comments for this PR (keyed by node id and `db:<databaseId>`). When provided, ONLY recorded comments count. */
  appPersonComments?: ReadonlyMap<string, PersonRef>;
};

export type ReadPeopleOptions = {
  appSlug?: string;
  appPersonCommentsByPr?: ReadonlyMap<number, ReadonlyMap<string, PersonRef>>;
};

export const text = (v: unknown) => (typeof v === "string" ? v : "");
export const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : undefined);
export const said = (by: string, body: string) => ({ by, text: clip(redact(body.trim()), TEXT_MAX) });

function lookupRecordedPerson(
  node: { id?: unknown; databaseId?: unknown },
  recorded?: ReadonlyMap<string, PersonRef>,
): PersonRef | undefined {
  if (!recorded) return undefined;
  const id = text(node.id).trim();
  if (id !== "") {
    const byId = recorded.get(id);
    if (byId) return byId;
  }
  const dbId = num(node.databaseId);
  if (dbId !== undefined) {
    const byDb = recorded.get(`db:${dbId}`);
    if (byDb) return byDb;
  }
  return undefined;
}

function isRecordedUserComment(node: { id?: unknown; databaseId?: unknown }, userCommentIds?: ReadonlySet<string>): boolean {
  if (!userCommentIds || userCommentIds.size === 0) return false;
  const id = text(node.id).trim();
  if (id !== "" && userCommentIds.has(id)) return true;
  const dbId = num(node.databaseId);
  if (dbId !== undefined && userCommentIds.has(`db:${dbId}`)) return true;
  return false;
}

/** Each PR's open findings, from the query's `data`: none for a PR GitHub didn't return. */
export function readPeople(data: unknown, numbers: number[], options?: ReadPeopleOptions): Map<number, PersonFinding[]> {
  const repo = (data as { repository?: Record<string, PullNode> } | null)?.repository ?? {};
  const out = new Map<number, PersonFinding[]>();
  for (const n of numbers) {
    const prOptions: OpenFindingsOptions | undefined = options
      ? {
          ...(options.appSlug ? { appSlug: options.appSlug } : {}),
          ...(options.appPersonCommentsByPr ? { appPersonComments: options.appPersonCommentsByPr.get(n) ?? new Map() } : {}),
        }
      : undefined;
    out.set(n, openFindings(repo[`p${n}`] ?? null, prOptions));
  }
  return out;
}

/** A PR's open findings: each person's request for changes still standing, then their unresolved threads. */
export function openFindings(pull: PullNode, options?: OpenFindingsOptions): PersonFinding[] {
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
    const firstActor = first ? threadCommentActor(first, options) : undefined;
    if (!first || !firstActor) continue;
    const people = comments.flatMap((c) => {
      const actor = threadCommentActor(c, options);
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

/** A human reviewer or a verified fleetd-posted human App comment; undefined for bots and outsiders. */
function threadCommentActor(c: CommentNode, options?: OpenFindingsOptions): { by: string; body: string; viaApp: boolean } | undefined {
  const raw = text(c.body);
  // Fleetd never posts automated review/train comments as line-level review threads, so quoting markers in a human line comment never hides it.
  if (reviewer(c)) return { by: text(c.author?.login), body: raw, viaApp: false };
  if (options?.appPersonComments !== undefined) {
    const recorded = lookupRecordedPerson(c, options.appPersonComments);
    if (recorded && (options.appSlug === undefined || isAppAuthor(c.author, options.appSlug))) {
      return { by: recorded.name, body: stripAppPersonFraming(raw, recorded.name), viaApp: true };
    }
    return undefined;
  }
  if (options?.appSlug) {
    const appPerson = parseAppPersonComment(raw, c.author, options.appSlug);
    if (appPerson) return { by: appPerson.person.name, body: appPerson.body, viaApp: true };
  }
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

/** Reads one review thread (or review comment, for fallback resolution) by node id together with its repository and PR number. */
export function reviewThreadNodeQuery(): string {
  return (
    "query($threadId: ID!) { node(id: $threadId) { __typename " +
    "... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } ...ThreadFields } " +
    "... on PullRequestReviewComment { id databaseId pullRequest { number repository { nameWithOwner } } } " +
    "} } " +
    THREAD_FIELDS_FRAGMENT
  );
}

/** Recent review threads on a PR, used to look up the GraphQL thread id of a newly posted line comment. */
export function recentReviewThreadsQuery(): string {
  return (
    "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { " +
    "reviewThreads(last: 20) { nodes { ...ThreadFields } } " +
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

export type RecordedThreadResolution = {
  at: string;
  by: ChangeWho;
  /** GitHub login reported as `resolvedBy.login` when fleetd performed the resolve (used to detect external re-resolutions). */
  resolvedByLogin?: string;
};

export type ThreadMapOptions = {
  /** Workspace people keyed by lowercase GitHub login. */
  peopleByLogin: ReadonlyMap<string, PersonRef>;
  /** Configured GitHub App slug, when known, to tighten App-posted person marker verification. */
  appSlug?: string;
  /** Recorded fleetd-posted human App comments for this PR (keyed by node id and `db:<databaseId>`). When provided, ONLY recorded comments are attributed as App-posted human comments. */
  appPersonComments?: ReadonlyMap<string, PersonRef>;
  /** Recorded comment ids posted via `pr_comment` (never dropped as automated even if they end with a marker). */
  userCommentIds?: ReadonlySet<string>;
  /** True when mapping a comment just posted via `pr_comment`, or a line-level review thread comment (never dropped as automated). */
  allowAutomated?: boolean;
  /** Recorded fleetd-initiated thread resolutions for this PR, keyed by thread id. */
  resolutions?: ReadonlyMap<string, RecordedThreadResolution>;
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
  if (!options.allowAutomated && !isRecordedUserComment(node, options.userCommentIds) && ours(raw)) return undefined;
  const id = text(node.id).trim() || (num(node.databaseId) !== undefined ? String(num(node.databaseId)) : "");
  if (id === "") return undefined;

  let by: ChangeWho;
  let visible: string;
  if (options.appPersonComments !== undefined) {
    const recorded = lookupRecordedPerson(node, options.appPersonComments);
    if (recorded && (options.appSlug === undefined || isAppAuthor(node.author, options.appSlug))) {
      by = { person: recorded };
      visible = stripAppPersonFraming(raw, recorded.name);
    } else {
      by = changeWhoOf(node.author, options.peopleByLogin);
      visible = raw;
    }
  } else {
    const appPerson = parseAppPersonComment(raw, node.author, options.appSlug);
    by = appPerson ? { person: appPerson.person } : changeWhoOf(node.author, options.peopleByLogin);
    visible = appPerson ? appPerson.body : raw;
  }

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
  // Fleetd never posts automated review/train comments as line-level review threads, so quoting markers in review threads never hides them.
  const commentOptions: ThreadMapOptions = options.allowAutomated ? options : { ...options, allowAutomated: true };
  const comments = rawNodes
    .map((c) => mapThreadComment(c, commentOptions))
    .filter((c): c is ChangeComment => c !== undefined);
  if (comments.length === 0) return undefined;
  comments.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  const path = text(node.path);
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
    if (options.resolvedAtOverride !== undefined || options.resolvedByOverride !== undefined) {
      thread.resolved = {
        ...(options.resolvedAtOverride !== undefined ? { at: options.resolvedAtOverride } : {}),
        by: options.resolvedByOverride ?? changeWhoOf(node.resolvedBy, options.peopleByLogin),
      };
    } else {
      const recorded = options.resolutions?.get(id);
      const ghLogin = text(node.resolvedBy?.login).trim().toLowerCase().replace(/\[bot\]$/, "");
      const recLogin = recorded?.resolvedByLogin?.trim().toLowerCase().replace(/\[bot\]$/, "") ?? "";
      if (recorded && (recLogin === "" || ghLogin === "" || recLogin === ghLogin)) {
        thread.resolved = { at: recorded.at, by: recorded.by };
      } else {
        // GitHub's GraphQL API does not expose `resolvedAt`: omit `at` honestly for external resolutions.
        thread.resolved = { by: changeWhoOf(node.resolvedBy, options.peopleByLogin) };
      }
    }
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
  const local = isOwn(change.prNumber);
  const name = local ? "fleetd" : gitWords(host.id).name;
  const blocks = findings.map((f) => {
    const head = `- ${where(f)}, ${f.kind === "changes" ? `@${f.by} requested changes` : `thread by @${f.by}`} (blocking) ${f.url}`;
    const lines = f.said.map((s) => `  @${s.by}: ${s.text.split("\n").join("\n    ")}`);
    if (local || host.id !== "github") {
      const id = replyId(f);
      lines.push(`  Reply with change action comment, change ${local ? change.repo + " " + changeLabel(change.prNumber) : change.prUrl}${id ? `, replyTo ${JSON.stringify(id)}` : ""} and body.`);
    } else if (f.kind === "thread" && f.replyTo !== undefined) {
      lines.push(`  Reply: gh api repos/${change.repo}/pulls/${change.prNumber}/comments/${f.replyTo}/replies -f body='…'`);
    }
    if (!local && host.id === "github" && f.kind === "changes") lines.push(`  Reply: gh pr comment ${change.prNumber} --repo ${change.repo} --body '…'`);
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
