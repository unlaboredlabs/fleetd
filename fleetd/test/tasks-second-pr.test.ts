// A writer resumed after its PR merged opens a second PR from another of its branches: its result, its lead's wake and
// the train carry that PR, not the merged one of its first branch.
import { expect, test } from "bun:test";
import { hubTaskPorts, taskHooks } from "../src/hub/tasks/ports.ts";
import type { Task } from "../src/shared/contracts.ts";
import { P, tasksKit, until } from "./tasks-kit.ts";
import { hostStub } from "./host-stub.ts";

type Pull = { number: number; state: string; merged_at?: string | null; draft?: boolean; head: { ref: string; repo: { full_name: string } } };

function github(pulls: () => Pull[]) {
  // The parts of a PR every list of GitHub's has and these tests don't look at.
  const whole = (p: Pull) => ({ ...p, head: { ...p.head, sha: "a".repeat(40) }, base: { ref: "main" } });
  const get = async (path: string) => {
    const head = /[?&]head=acme:([^&]+)/.exec(path)?.[1];
    if (head !== undefined) return { ok: true as const, value: pulls().filter((p) => p.head.ref === head).map(whole) };
    if (path.includes("state=open")) return { ok: true as const, value: pulls().filter((p) => p.state === "open").sort((a, b) => b.number - a.number) };
    return { ok: false as const, status: 404, message: "Not Found" };
  };
  const host = hostStub(get);
  return Object.assign(host, { pull: async () => ({ state: "open", head: { sha: "" } }) as never, checkRuns: async () => [] });
}

const pull = (number: number, ref: string, state: "open" | "merged" | "closed", extra: Partial<Pull> = {}): Pull => ({
  number,
  state: state === "merged" ? "closed" : state,
  ...(state === "merged" ? { merged_at: "2026-12-14T20:51:14Z" } : {}),
  head: { ref, repo: { full_name: "acme/shop" } },
  ...extra,
});

/** A writer ends with GitHub holding `pulls`; its task once the lookup set its PR, and the kit. */
async function writerEnds(pulls: (branch: string) => Pull[]) {
  const k = tasksKit();
  let branch = "";
  taskHooks(k.hub).train = { onTaskPr: () => {}, github: github(() => pulls(branch)) };
  const real = hubTaskPorts(k.hub);
  k.ports.branchPr = (remote, b, taskId, confirmed) => real.branchPr(remote, b, taskId, confirmed);
  void k.t.run();
  const task = await k.spawn("Bank sync");
  branch = task.branch!;
  k.threadRow("s1", "completed", "Opened the follow-up PR.");
  k.thread("thread.completed", "s1", { runId: "r1", endCause: "completed" });
  await until(() => k.ports.prsFound.length === 1);
  return { k, task: k.t.get(task.taskId) as Task };
}

test("a resumed writer's second PR, from another of its branches after its first merged, is its result's, its wake's and the train's", async () => {
  const { k, task } = await writerEnds((b) => [pull(60, b, "merged"), pull(62, `${b}-2`, "open")]);
  expect(task.result?.prUrl).toBe("https://github.com/acme/shop/pull/62");
  expect(k.ports.wakes.at(-1)).toEqual({ r: P, kind: "quiet", text: `- ${task.taskId}'s PR: https://github.com/acme/shop/pull/62` });
  // The train's auto-enqueue reads the task's result: #62 goes on as the task's, with its reviewers.
  expect(k.ports.prsFound).toEqual([task.taskId]);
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
