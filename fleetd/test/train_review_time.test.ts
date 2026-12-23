// A change's time in review as the train records it: being reviewed until the reviews or a person send it back, then
// with its writer until a new head is taken up. Whatever ends it, its spans follow each other with no gap or overlap.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { foldSome } from "../src/hub/metrics/pipeline_store.ts";
import { write } from "../src/hub/time/store.ts";
import type { GhOut } from "../src/hub/train/gh.ts";
import { withReviews } from "../src/hub/reviews/service.ts";
import { PROJECT, Kit, REPO } from "./train_kit.ts";

setDefaultTimeout(30_000);
let kits: Kit[] = [];
afterEach(() => { for (const k of kits.splice(0)) k.done(); });

const MIN = 60_000;

async function lab(prepare?: (k: Kit) => void) {
  const k = new Kit();
  kits.push(k);
  prepare?.(k);
  let train = k.train;
  let reviews = withReviews(train, k.host);
  /** The people who asked for changes on GitHub and haven't been answered. */
  const people = new Set<string>();
  const answer = k.gh.answer.bind(k.gh);
  k.gh.answer = (args: string[]): GhOut => {
    const query = args.find((a) => a.startsWith("query="));
    if (!args.includes("graphql") || !query?.includes("reviewThreads")) return answer(args);
    const nodes = [...people].map((login, i) => ({
      databaseId: i + 1, state: "CHANGES_REQUESTED", body: "Please split this.", url: `https://github.com/${REPO}/pull/7#pullrequestreview-${i + 1}`,
      authorAssociation: "MEMBER", author: { login, __typename: "User" },
    }));
    const repository = Object.fromEntries([...query.matchAll(/p(\d+): pullRequest/g)].map((m) => [`p${m[1]}`, { reviews: { nodes }, reviewThreads: { nodes: [] } }]));
    return { exitCode: 0, stdout: JSON.stringify({ data: { repository } }), stderr: "" };
  };
  k.pr(7, "fleetd/T7-a", { "a.md": "a\n" });
  await k.enqueue(7);
  const began = k.clock.ms;
  const wait = (minutes: number) => { k.clock.ms += minutes * MIN; };
  return {
    k,
    people,
    wait,
    reviews: () => reviews,
    restart: () => { reviews = withReviews((train = k.restarted()), k.host); },
    /** A reviewer's verdict on the change's head, the newest one's unless `taskId` names another. */
    verdict: async (blocking: number, resolved?: { id: string; status: "fixed" | "open" }[], taskId = `T${49 + k.host.spawns.length}`) => {
      const { headSha } = k.change(7);
      const findings = blocking > 0 ? [{ severity: "blocking", claim: "Broken result", evidence: "trace" }] : [];
      const data = { taskId, prHeadSha: headSha, blocking, nonBlocking: 0, summary: "Checked the change and its tests on this head.", findings, ...(resolved ? { resolved } : {}) };
      k.db.conn.query("INSERT INTO review_verdicts (task_id, sha, blocking, at_ms, data) VALUES (?, ?, ?, ?, ?)").run(taskId, headSha, blocking, k.clock.ms, JSON.stringify(data));
      await reviews.handle({ seq: 0, eventType: "review.verdict", data: { taskId } });
    },
    push: async (text: string) => {
      k.pr(7, "fleetd/T7-a", { "a.md": text });
      await train.step(REPO);
    },
    close: async () => {
      k.gh.pulls.get(7)!.state = "closed";
      await train.step(REPO);
    },
    /** The change's time up to the first `n` spans, in minutes, once they are shown to follow each other exactly. */
    lane: () => {
      const spans = k.host.spans.filter((s) => String(s.srcKey).startsWith("change/")) as { srcKey: string; kind: string; startMs: number; endMs?: number }[];
      expect(new Set(spans.map((s) => s.srcKey)).size).toBe(spans.length);
      let at = began;
      for (const s of spans) {
        expect(s.startMs).toBe(at);
        at = s.endMs ?? k.clock.ms;
      }
      expect(spans.slice(0, -1).every((s) => s.endMs !== undefined)).toBe(true);
      expect(at).toBe(k.clock.ms);
      return spans.map((s) => [s.kind, ((s.endMs ?? k.clock.ms) - s.startMs) / MIN]).filter(([, m]) => m !== 0);
    },
  };
}

test("a review that blocks starts the fixing, and the new head it lets in goes back to being reviewed", async () => {
  const l = await lab();
  l.wait(9);
  await l.verdict(1);
  expect(l.k.change(7).state).toBe("reviewing");
  l.wait(30);
  await l.push("fixed\n");
  l.wait(6);
  await l.verdict(0, [{ id: "M1", status: "fixed" }]);
  expect(l.k.change(7).state).not.toBe("reviewing");
  expect(l.lane().slice(0, 3)).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6]]);
});

test("a restart in the middle neither loses the fixing nor counts it twice", async () => {
  const l = await lab();
  l.wait(9);
  await l.verdict(1);
  l.wait(10);
  l.restart();
  await l.reviews().again(l.k.change(7));
  l.wait(20);
  await l.push("fixed\n");
  l.wait(6);
  expect(l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6]]);
});

test("a blocker sent while another reviewer is paused starts the fixing, and a push ends it before that one resumes", async () => {
  const l = await lab((k) => { k.host.picked = ["claude-opus-5-5", "gpt-6.3-astra"].map((model) => ({ model, effort: "high", fast: false })); });
  l.wait(9);
  Object.assign(l.k.host.tasks.get("T50")!, { state: "idle", parked: true });
  await l.verdict(1, undefined, "T51");
  expect(l.k.host.sends).toHaveLength(1);
  l.wait(30);
  await l.push("fixed\n");
  l.wait(6);
  expect(l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6]]);
});

test("a screen check that passes leaves a person's open request with its writer", async () => {
  const l = await lab((k) => {
    k.commitMain({ ".fleetd/screen-check.json": JSON.stringify({ paths: ["**"], build: "build", start: "start", startFresh: "start --fresh" }) });
    Object.assign(k.host, { proofSteps: () => [{ text: "Open Settings" }, { text: "Check name" }, { text: "Press Save" }] });
  });
  l.people.add("ana");
  l.wait(9);
  await l.reviews().peoplePass();
  l.wait(2);
  await l.verdict(0, undefined, `T${50 + l.k.host.spawns.findIndex((s) => s.screens)}`);
  expect(l.k.change(7).lastError).toContain("@ana requested changes");
  l.wait(28);
  await l.reviews().peoplePass();
  expect(l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
});

test("a person's request for changes is time spent fixing, until they are answered", async () => {
  const l = await lab();
  l.people.add("ana");
  l.wait(9);
  await l.verdict(0);
  expect(l.k.change(7).lastError).toContain("@ana requested changes");
  l.wait(30);
  l.people.clear();
  await l.reviews().peoplePass();
  l.wait(1);
  expect(l.k.change(7).lastError ?? "").not.toContain("@ana requested changes");
  const lane = l.lane();
  expect(lane.slice(0, 2)).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
  expect(lane.slice(2).map(([kind]) => kind)).not.toContain("change.fixing");
});

test("the hold at the round limit isn't fixing, and neither is what follows a choice to merge it as it is", async () => {
  const l = await lab();
  l.wait(9);
  await l.verdict(1);
  for (const round of [2, 3]) {
    l.wait(30);
    await l.push(`revision ${round}\n`);
    l.wait(6);
    await l.verdict(0, [{ id: "M1", status: "open" }]);
  }
  // Out of rounds: nobody is told to fix it until someone chooses.
  l.wait(50);
  await l.reviews().choose(REPO, 7, "merge", { by: "owner", isPerson: true, authorize: (project) => expect(project).toEqual(PROJECT) });
  l.wait(4);
  expect(l.k.change(7).state).not.toBe("reviewing");
  const lane = l.lane();
  expect(lane.slice(0, 5)).toEqual([["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6], ["change.fixing", 30], ["change.reviewing", 56]]);
  expect(lane.slice(5).map(([kind]) => kind)).not.toContain("change.fixing");
});

test("a pull request closed while it is fixed ends its time there", async () => {
  const l = await lab();
  l.wait(9);
  await l.verdict(1);
  l.wait(30);
  await l.close();
  expect(l.k.change(7).state).toBe("abandoned");
  expect(l.lane()).toEqual([["change.reviewing", 9], ["change.fixing", 30]]);
  expect(l.k.host.spans.every((s) => s.endMs !== undefined)).toBe(true);
});

test("Factory's review stage counts both halves, as it did the whole", () => {
  const k = new Kit();
  kits.push(k);
  const c = k.db.conn;
  const at = k.clock.ms;
  const merge = (change: string, spans: [kind: string, minutes: number][]) => {
    c.query("INSERT INTO metric_merges (repo, unit_key, merged_ms, route, change_id, src) VALUES (?, ?, ?, 'train', ?, 'live')").run(REPO, change, at + 60 * MIN, change);
    let from = at;
    for (const [kind, minutes] of spans) {
      write(c, { src: "h", srcKey: `change/${change}/${from}`, lane: change, ids: {}, kind: kind as never, status: "ok", startMs: from, endMs: (from += minutes * MIN) });
    }
  };
  merge("X1", [["change.review", 45], ["change.ci", 15]]);
  merge("X2", [["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6], ["change.ci", 15]]);
  foldSome(c, at + 120 * MIN);
  const rows = c.query("SELECT review_ms, ci_ms FROM metric_pipeline ORDER BY change_id").all();
  expect(rows).toEqual(Array(2).fill({ review_ms: 45 * MIN, ci_ms: 15 * MIN }));
});
