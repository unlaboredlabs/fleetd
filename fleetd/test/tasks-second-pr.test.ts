// A writer resumed after its PR merged opens a second PR from another of its branches: its result, its lead's wake and
// the train carry that PR, not the merged one of its first branch.
import { expect, test } from "bun:test";
import { hubTaskPorts, taskHooks } from "../src/hub/tasks/ports.ts";
import { writersOpenPr } from "../src/hub/tasks/pr.ts";
import type { Task } from "../src/shared/contracts.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";

type Pull = { number: number; state: string; merged_at?: string | null; draft?: boolean; head: { ref: string; repo: { full_name: string } } };

/** A GitHub that lists `pulls` of acme/shop as `pulls?head=` and `pulls?state=open` do; `paths` keeps what was asked. */
function github(pulls: () => Pull[], openDown: boolean | "silent" = false) {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    const head = /[?&]head=acme:([^&]+)/.exec(path)?.[1];
    if (head !== undefined) return { ok: true as const, value: pulls().filter((p) => p.head.ref === head) };
    if (path.includes("state=open") && openDown === "silent") return new Promise<never>(() => {});
    if (path.includes("state=open") && openDown) return { ok: false as const, status: 503, message: "Service Unavailable" };
    if (path.includes("state=open")) return { ok: true as const, value: pulls().filter((p) => p.state === "open").sort((a, b) => b.number - a.number) };
    return { ok: false as const, status: 404, message: "Not Found" };
  };
  return { paths, github: { get, pull: async () => ({ state: "open", head: { sha: "" } }), checkRuns: async () => [] } };
}

const pull = (number: number, ref: string, state: "open" | "merged" | "closed", extra: Partial<Pull> = {}): Pull => ({
  number,
  state: state === "merged" ? "closed" : state,
  ...(state === "merged" ? { merged_at: "2026-12-14T20:51:14Z" } : {}),
  head: { ref, repo: { full_name: "acme/shop" } },
  ...extra,
});

/** A writer ends with GitHub holding `pulls`; its task once the lookup set its PR, and the kit. */
async function writerEnds(pulls: (branch: string) => Pull[], { openDown = false as boolean | "silent", report = "Opened the follow-up PR." } = {}) {
  const k = tasksKit();
  let branch = "";
  const gh = github(() => pulls(branch), openDown);
  taskHooks(k.hub).train = { onTaskPr: () => {}, github: gh.github };
  const real = hubTaskPorts(k.hub);
  k.ports.branchPr = (remote, b, taskId, confirmed) => real.branchPr(remote, b, taskId, confirmed);
  void k.t.run();
  const task = await k.spawn("Bank sync");
  branch = task.branch!;
  k.threadRow("s1", "completed", report);
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.ports.prsFound.length === 1);
  return { k, task: k.t.get(task.taskId) as Task, paths: gh.paths };
}

test("a resumed writer's second PR, from another of its branches after its first merged, is its result's, its wake's and the train's", async () => {
  const { k, task } = await writerEnds((b) => [pull(60, b, "merged"), pull(62, `${b}-2`, "open")]);
  expect(task.result?.prUrl).toBe("https://github.com/acme/shop/pull/62");
  expect(k.ports.wakes.at(-1)).toEqual({ r: P, kind: "quiet", text: `- ${task.taskId}'s PR: https://github.com/acme/shop/pull/62` });
  // The train's auto-enqueue reads the task's result: #62 goes on as the task's, with its reviewers.
  expect(k.ports.prsFound).toEqual([task.taskId]);
  k.hub.shutdown.abort();
});

test("a writer whose own branch has its open PR keeps it, without reading the repo's other PRs", async () => {
  const { k, task, paths } = await writerEnds((b) => [pull(12, b, "open"), pull(13, `${b}-2`, "open")]);
  expect(task.result?.prUrl).toBe("https://github.com/acme/shop/pull/12");
  expect(paths.some((p) => p.includes("state=open"))).toBe(false);
  k.hub.shutdown.abort();
});

test("a writer whose only PR merged keeps it: another task's, a person's, a fork's or a draft PR is not its", async () => {
  const { k, task } = await writerEnds((b) => [
    pull(60, b, "merged"),
    pull(70, b.replace(/T1-/, "T19-"), "open"),
    pull(71, "fix-typo", "open"),
    pull(72, `${b}-3`, "open", { head: { ref: `${b}-3`, repo: { full_name: "someone/shop" } } }),
    pull(73, `${b}-4`, "open", { draft: true }),
  ]);
  expect(task.result?.prUrl).toBe("https://github.com/acme/shop/pull/60");
  k.hub.shutdown.abort();
});

test("a merged PR its branch's read confirmed stays its result when the repo's open PRs can't be read, whatever the report links", async () => {
  const { k, task } = await writerEnds((b) => [pull(60, b, "merged")], { openDown: true, report: "Verified. Related work by someone else: https://github.com/acme/shop/pull/90" });
  expect(task.result?.prUrl).toBe("https://github.com/acme/shop/pull/60");
  k.hub.shutdown.abort();
});

test("a merged PR its branch's read confirmed stays its result when the repo's open PRs aren't read before the lookup's deadline", async () => {
  // The lookup's deadline (PR_LOOKUP_TIMEOUT_MS) passes in 50 ms here.
  const timers = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => timers(fn, ms === 60_000 ? 50 : ms, ...rest)) as typeof setTimeout;
  try {
    const { k, task } = await writerEnds((b) => [pull(60, b, "merged")], { openDown: "silent", report: "Verified. Related work by someone else: https://github.com/acme/shop/pull/90" });
    expect(task.result?.prUrl).toBe("https://github.com/acme/shop/pull/60");
    k.hub.shutdown.abort();
  } finally {
    globalThis.setTimeout = timers;
  }
});

test("writersOpenPr takes the newest open PR of the writer's other branches", () => {
  const open = [
    { number: 9, head: { ref: "fleetd/T7-pricing-3", repo: { full_name: "Acme/Shop" } } },
    { number: 8, head: { ref: "fleetd/T7-pricing-2", repo: { full_name: "acme/shop" } } },
  ];
  expect(writersOpenPr("acme/shop", "T7", "fleetd/T7-pricing", open)).toBe("https://github.com/acme/shop/pull/9");
  expect(writersOpenPr("acme/shop", "T7", "fleetd/T7-pricing", [{ number: 5, head: { ref: "fleetd/T7-pricing", repo: { full_name: "acme/shop" } } }])).toBeUndefined();
  expect(writersOpenPr("acme/shop", "T8", "fleetd/T8-pricing", open)).toBeUndefined();
});
