// People's reviews on GitHub (reviews/people.ts) and the agent's review posted on the PR (reviews/post.ts), over the
// train kit with GitHub's GraphQL answers built by hand in the shape GitHub gives them: a person's "Request changes"
// and unresolved threads reach the writer as blocking findings and hold the merge until GitHub says they are
// answered; bots, plain comments and fleetd's own posts are no findings; a failed read holds nothing.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GhOut } from "../src/hub/train/gh.ts";
import { PEOPLE_HOLD } from "../src/hub/reviews/people.ts";
import { formatAgentComment, formatAppPersonComment, mapThreadComment, openFindings, peopleQuery } from "../src/hub/reviews/people_rules.ts";
import { openBlocking } from "../src/hub/reviews/read.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { Kit, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);

let kits: Kit[] = [];
afterEach(() => {
  for (const k of kits) k.done();
  kits = [];
});

const person = (login: string) => ({ login, __typename: "User" });
const ok = (body: unknown): GhOut => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" });

type GhAuthor = { login?: string; __typename?: string } | null;
type Review = { databaseId: number; state: string; body: string; url: string; authorAssociation: string; author: GhAuthor };
type Comment = { databaseId: number; body: string; url: string; authorAssociation: string; author: GhAuthor };
type Thread = { isResolved: boolean; isOutdated: boolean; path: string; line: number | null; originalLine: number; comments: { nodes: Comment[] } };
type PullNode = { author?: { login: string }; reviews: { nodes: Review[] }; reviewThreads: { nodes: Thread[] } };

const review = (id: number, login: string, state: string, body = "", author: GhAuthor = person(login), authorAssociation = "MEMBER"): Review => ({
  databaseId: id,
  state,
  body,
  url: `https://github.com/${REPO}/pull/7#pullrequestreview-${id}`,
  authorAssociation,
  author,
});
const thread = (
  id: number,
  login: string,
  path: string,
  line: number | null,
  body: string,
  extra: Partial<Thread> = {},
  author: GhAuthor = person(login),
  authorAssociation = "MEMBER",
): Thread => ({
  isResolved: false,
  isOutdated: false,
  path,
  line,
  originalLine: line ?? 3,
  comments: { nodes: [{ databaseId: id, body, url: `https://github.com/${REPO}/pull/7#discussion_r${id}`, authorAssociation, author }] },
  ...extra,
});

/** The kit, its gate, and GitHub's people as the test sets them: each PR's reviews and threads, and the comments posted. */
function lab() {
  const k = new Kit();
  kits.push(k);
  const reviews = withReviews(k.train, k.host);
  const people = new Map<number, PullNode>();
  const posted: { method: string; path: string; body: string }[] = [];
  let peopleReads = 0;
  let failReads = false;
  const answer = k.gh.answer.bind(k.gh);
  k.gh.answer = (args: string[]) => {
    const query = args.find((a) => a.startsWith("query="));
    if (args.includes("graphql") && query?.includes("reviewThreads")) {
      peopleReads++;
      if (failReads) return ok({ errors: [{ message: "API rate limit exceeded for installation" }] });
      const repository: Record<string, PullNode | null> = {};
      for (const m of query.matchAll(/p(\d+): pullRequest\(number: (\d+)\)/g)) repository[`p${m[1]}`] = people.get(Number(m[2])) ?? null;
      return ok({ data: { repository } });
    }
    const method = args[args.indexOf("-X") + 1] ?? "GET";
    const path = args.find((a) => a.startsWith("repos/")) ?? "";
    const body = args.find((a) => a.startsWith("body="))?.slice(5) ?? "";
    if (/^repos\/[^/]+\/[^/]+\/issues\/(\d+\/comments|comments\/\d+)$/.test(path) && method !== "GET") {
      posted.push({ method, path, body });
      return ok({ id: 9001 });
    }
    return answer(args);
  };
  const verdict = async (taskId: string, sha: string, blocking: number, summary = "a.md:1 fine") => {
    k.db.conn
      .query("INSERT INTO review_verdicts (task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, NULL, ?, ?, 0, ?)")
      .run(taskId, sha, blocking, JSON.stringify({ taskId, prHeadSha: sha, blocking, nonBlocking: 1, summary, findings: [] }));
    await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId, prHeadSha: sha, blocking, nonBlocking: 1 } });
  };
  /** A minute on, as the poll loop would: the repo is read again and acted on. */
  const poll = async () => {
    k.clock.ms += 61_000;
    await reviews.peoplePass();
  };
  return {
    k,
    reviews,
    people,
    posted,
    verdict,
    poll,
    reads: () => peopleReads,
    failing: (v: boolean) => {
      failReads = v;
    },
  };
}

test("a person's request for changes goes to the writer as blocking findings and holds the merge until they dismiss it", async () => {
  const { k, people, verdict, poll } = lab();
  k.pr(7, "fleetd/T7-a", { "a.md": "a\n" });
  people.set(7, { reviews: { nodes: [review(1, "ana", "CHANGES_REQUESTED", "Please split this.")] }, reviewThreads: { nodes: [thread(11, "ana", "a.md", 1, "Not this line.")] } });
  const change = await k.enqueue(7);
  await verdict("T50", change.headSha, 0);
  // The agent found nothing, but a person did: it waits in review, and the writer has their findings.
  expect(k.change(7).state).toBe("reviewing");
  expect(k.change(7).lastError).toBe(`${PEOPLE_HOLD}@ana requested changes; 1 unresolved review thread (@ana); sent to T7`);
  const toWriter = k.host.sends.filter(([to]) => to === "T7");
  expect(toWriter.length).toBe(1);
  const text = toWriter[0]![1];
  expect(text).toContain("people reviewed it on GitHub: @ana requested changes; 1 unresolved review thread (@ana)");
  expect(text).toContain("- the whole PR, @ana requested changes (blocking)");
  expect(text).toContain("@ana: Please split this.");
  expect(text).toContain("- a.md:1, thread by @ana (blocking)");
  expect(text).toContain(`gh api repos/${REPO}/pulls/7/comments/11/replies`);
  expect(text).toContain("Never resolve a person's thread or dismiss their review");
  expect(openBlocking(k.train.records.db, change.prUrl)).toContain("@ana requested changes on GitHub (blocking)");
  // Each pass reads it again, but sends nothing twice; the train keeps it out of the line.
  await poll();
  await k.settle();
  expect(k.host.sends.filter(([to]) => to === "T7").length).toBe(1);
  expect(k.change(7).state).toBe("reviewing");
  // The writer replied; ana dismisses her review and resolves the thread: it is ready, and merges.
  people.set(7, { reviews: { nodes: [review(1, "ana", "DISMISSED", "Please split this.")] }, reviewThreads: { nodes: [thread(11, "ana", "a.md", 1, "Not this line.", { isResolved: true })] } });
  await poll();
  expect(k.change(7).state).toBe("ready");
  await k.settle();
  expect(k.change(7).state).toBe("merged");
});

test("a person's new thread on a ready PR sends it back to review; a new comment on it reaches the writer; resolved, it merges", async () => {
  const { k, people, verdict, poll } = lab();
  k.pr(8, "fleetd/T8-a", { "a.md": "a\n" });
  const change = await k.enqueue(8);
  await verdict("T50", change.headSha, 0);
  expect(k.change(8).state).toBe("ready");
  people.set(8, { reviews: { nodes: [review(2, "ben", "COMMENTED", "")] }, reviewThreads: { nodes: [thread(21, "ben", "a.md", 1, "Why a?")] } });
  await poll();
  expect(k.change(8)).toMatchObject({ state: "reviewing", lastError: `${PEOPLE_HOLD}1 unresolved review thread (@ben); sent to T8` });
  await k.settle();
  expect(k.change(8).state).toBe("reviewing");
  // The writer replies on the thread, as the PR's author: its own reply never comes back to it.
  const t = thread(21, "ben", "a.md", 1, "Why a?");
  t.comments.nodes.push({ databaseId: 22, body: "a is the cache key.", url: "u", authorAssociation: "COLLABORATOR", author: person("devon") });
  people.set(8, { author: person("devon"), reviews: { nodes: [] }, reviewThreads: { nodes: [t] } });
  await poll();
  expect(k.host.sends.filter(([to]) => to === "T8").length).toBe(1);
  // Ben answers it on the same thread: that comment goes to the writer, with the thread so far.
  t.comments.nodes.push({ databaseId: 23, body: "Still not convinced.", url: "u", authorAssociation: "MEMBER", author: person("ben") });
  await poll();
  const toWriter = k.host.sends.filter(([to]) => to === "T8");
  expect(toWriter.length).toBe(2);
  expect(toWriter[1]![1]).toContain("@devon: a is the cache key.");
  expect(toWriter[1]![1]).toContain("@ben: Still not convinced.");
  t.isResolved = true;
  await k.settle();
  expect(k.change(8).state).toBe("merged");
});

test("a held PR's re-review after the writer's fix never rides the train: the ready PR behind it merges alone, at once", async () => {
  const { k, people, verdict, poll } = lab();
  k.pr(13, "fleetd/T13-a", { "a.md": "a\n" });
  const held = await k.enqueue(13);
  await verdict("T50", held.headSha, 0);
  people.set(13, { reviews: { nodes: [review(51, "ana", "CHANGES_REQUESTED", "Not like this.")] }, reviewThreads: { nodes: [] } });
  await poll();
  expect(k.change(13).state).toBe("reviewing");
  k.pr(14, "fleetd/T14-b", { "b.md": "b\n" });
  const ready = await k.enqueue(14);
  await verdict("T51", ready.headSha, 0);
  expect(k.change(14).state).toBe("ready");
  // The writer pushes its fix; ana hasn't looked again. Its re-review starts, and is still at work.
  k.pr(13, "fleetd/T13-a", { "a.md": "fixed\n" });
  const before = k.clock.ms;
  await k.settle();
  expect(k.change(13).state).toBe("reviewing");
  expect(k.change(13).headSha).not.toBe(held.headSha);
  expect(k.change(14).state).toBe("merged");
  // No batch PR was opened with the held one in it, and the ready one didn't wait out a re-review.
  expect([...k.gh.pulls.keys()].every((n) => n < 100)).toBe(true);
  expect(k.clock.ms - before).toBeLessThan(5 * 61_000);
});

test("App-posted person attribution requires verified fleetd-posted comment or matching appSlug+header; copied/spoofed bot comments never hold", () => {
  const appBot = { login: "fleetd-dev", __typename: "Bot" };
  const otherBot = { login: "other-app", __typename: "Bot" };
  const jo = { personId: "p_234567ab", name: "Jo" };
  const joText = formatAppPersonComment(jo, "Please guard against null.");
  const makePull = (c: Comment) => ({
    author: appBot,
    reviews: { nodes: [] },
    reviewThreads: { nodes: [thread(c.databaseId, "", "a.md", 1, c.body, {}, c.author, c.authorAssociation)] },
  });

  // 1. Verified fleetd-posted human App comment (in appPersonComments) holds the PR with clean text and name.
  const validComment: Comment = { databaseId: 61, body: joText, url: "u", authorAssociation: "NONE", author: appBot };
  const recorded = new Map([["db:61", jo]]);
  const held = openFindings(makePull(validComment), { appSlug: "fleetd-dev", appPersonComments: recorded });
  expect(held).toHaveLength(1);
  expect(held[0]!.by).toBe("Jo");
  expect(held[0]!.said[0]!.text).toBe("Please guard against null.");

  // 2. Without appSlug or appPersonComments, NO bot comment holds the PR (even with a valid marker).
  expect(openFindings(makePull(validComment))).toHaveLength(0);

  // 3. Another bot copying Jo's exact formatted comment neither maps to Jo nor holds the PR.
  const otherCopy: Comment = { databaseId: 62, body: joText, url: "u", authorAssociation: "NONE", author: otherBot };
  expect(openFindings(makePull(otherCopy))).toHaveLength(0);
  expect(openFindings(makePull(otherCopy), { appSlug: "fleetd-dev" })).toHaveLength(0);
  expect(mapThreadComment({ id: "PRRC_62", ...otherCopy }, { peopleByLogin: new Map(), appSlug: "fleetd-dev" })?.by).toEqual({ login: "other-app" });

  // 4. An agent copying Jo's comment via formatAgentComment through fleetd's own App neither maps to Jo nor holds the PR.
  const writerCopyBody = formatAgentComment("Writer", joText);
  const writerCopy: Comment = { databaseId: 63, body: writerCopyBody, url: "u", authorAssociation: "NONE", author: appBot };
  expect(openFindings(makePull(writerCopy))).toHaveLength(0);
  expect(openFindings(makePull(writerCopy), { appSlug: "fleetd-dev" })).toHaveLength(0);
  expect(mapThreadComment({ id: "PRRC_63", ...writerCopy }, { peopleByLogin: new Map(), appSlug: "fleetd-dev" })?.by).toEqual({ login: "fleetd-dev" });

  // 5. Even raw forged text from the same App is rejected when appPersonComments is provided and does not record that comment id.
  const forgedSameApp: Comment = { databaseId: 64, body: joText, url: "u", authorAssociation: "NONE", author: appBot };
  expect(openFindings(makePull(forgedSameApp), { appSlug: "fleetd-dev", appPersonComments: recorded })).toHaveLength(0);
  expect(mapThreadComment({ id: "PRRC_64", ...forgedSameApp }, { peopleByLogin: new Map(), appSlug: "fleetd-dev", appPersonComments: recorded })?.by).toEqual({
    login: "fleetd-dev",
  });

  // 6. Outsider human or deleted user spoofing the marker never holds.
  const outsiderSpoof: Comment = { databaseId: 65, body: joText, url: "u", authorAssociation: "NONE", author: person("random-outsider") };
  const ghostSpoof: Comment = { databaseId: 66, body: joText, url: "u", authorAssociation: "NONE", author: null };
  expect(openFindings(makePull(outsiderSpoof), { appSlug: "fleetd-dev" })).toHaveLength(0);
  expect(openFindings(makePull(ghostSpoof), { appSlug: "fleetd-dev" })).toHaveLength(0);

  // 7. A human reviewer quoting <!-- fleetd:review --> or <!-- fleetd:train --> on a line comment STILL holds the PR.
  const quotingHuman: Comment = {
    databaseId: 67,
    body: "The parser misses <!-- fleetd:review --> and <!-- fleetd:train -->",
    url: "u",
    authorAssociation: "MEMBER",
    author: person("ana"),
  };
  const quotedFindings = openFindings(makePull(quotingHuman));
  expect(quotedFindings).toHaveLength(1);
  expect(quotedFindings[0]!.by).toBe("ana");
});

test("peopleQuery keeps the exact GraphQL shape used by the merge train (no extra thread calls or fields)", () => {
  const q = peopleQuery([7, 8]);
  expect(q).toContain("p7: pullRequest(number: 7)");
  expect(q).toContain("p8: pullRequest(number: 8)");
  expect(q).not.toContain("pageInfo");
  expect(q).not.toContain("diffSide");
  expect(q).not.toContain("startLine");
  expect(q).not.toContain("resolvedBy");
});
