// W9 part 6 on a project that isn't fleetd, the part on main so far (#405): a writer commits and pushes its branch,
// then, while it still runs, its worktree and local branch are deleted and its node is killed. The task resumes by
// itself once the restarted node says it has reported the run it cut off (no message from the lead): the node rebuilds
// the worktree at the same path from origin/<branch>, freshly fetched, and the agent's message starts with a note
// saying so. The person's checkout is byte for byte as they left it.
// TODO(W9 self-healing lab): the lead's next wake says "resumed automatically"; a SIGTERM'd node; a session that dies
// twice on the same command escalates once.
import fs from "node:fs";
import { check, ok, sleep } from "../harness.ts";
import type { Factory } from "./kit.ts";
import { git } from "./project.ts";

export async function selfHealing(f: Factory) {
  const { project } = f;
  const human = f.humanCheckout();
  const w = await f.workstream("Stock report.");
  // The stand-in runs each `lab-run:` line as a Bash call: commit and push the report, then keep working, in one call,
  // so the run is inside it from the push on. Split in two, the worktree went between the calls on a slow runner and
  // the next one's shell couldn't start in it (`spawn sh ENOENT`): the run ended before its node died (#1151's CI).
  // `lab-slow` keeps that gap wide open here, so a split comes back failing every time.
  const spawned = await f.spawnWriter(
    w,
    "stock report",
    [
      "Write the stock report, commit and push it, then keep checking stock.",
      "lab-run: printf 'apples: 3\\n' > REPORT.md && git add REPORT.md && git commit -q -m 'report: stock levels' && git push -q origin HEAD && sleep 600",
      "lab-slow: 1000",
    ].join("\n"),
  );
  const taskId = spawned.taskId as string;
  const running = await f.waitTask(taskId, ["running"]);
  const threadId = running.threadRef.threadId as string;
  const branch = running.branch as string;
  // The node's session record names the worktree from its launch; the task gets it when the hub reads the changes.
  const wt = await f.until(`${taskId}'s worktree`, 30_000, async () => (f.sessionSummary(threadId)?.worktreePath as string | undefined) ?? (await sleep(250), undefined));
  const pushed = await f.until(`${branch} pushed to origin`, 60_000, async () => {
    const sha = git(project.bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
    return sha === "" ? (await sleep(250), undefined) : sha;
  });
  ok(`${taskId} pushed ${branch} at ${pushed.slice(0, 7)} and is still running`);

  // Lost under it: the worktree's directory and the local branch, as a cleanup or a person might; then, a while later
  // (longer than `lab-slow`), the node dies.
  const beforeLoss = await f.cursor();
  git(project.root, "worktree", "remove", "--force", "--force", wt);
  git(project.root, "branch", "-q", "-D", branch);
  check(!fs.existsSync(wt), `${wt} is gone`);
  await sleep(2000);
  const ended = (await f.eventsSince(beforeLoss)).filter((e) => e.threadId === threadId && /^thread\.(completed|failed|interrupted)$/u.test(e.type));
  check(ended.length === 0, `${taskId}'s run is still going when its node dies: ${ended.map((e) => `${e.type} ${e.summary}`).join("; ")}`);
  const beforeKill = await f.cursor();
  await f.killNode();
  await f.startNode();
  // The restarted node ends the cut run (and reaps its processes) before anything is sent to it.
  const cut = await f.waitEvent(`${taskId}'s cut run ends`, 60_000, {
    cursor: beforeKill,
    types: ["thread.completed", "thread.failed", "thread.interrupted"],
    match: (e) => e.threadId === threadId,
  });
  ok(`worktree and local branch deleted, node SIGKILLed and restarted: ${cut.event.type} "${cut.event.summary}"; ${taskId} is ${(await f.task(taskId)).state}`);

  // It resumes by itself: the session resumes in a worktree rebuilt from the pushed branch.
  const from = cut.cursor;
  await f
    .waitEvent(`${taskId}'s resumed turn ends`, 120_000, {
      cursor: from,
      types: ["thread.completed", "thread.failed", "thread.interrupted"],
      match: (e) => e.threadId === threadId,
    })
    .catch(async (error: unknown) => {
      // The hub logs nothing on the way to a resume: what it holds for the task says where the resume stopped (W274;
      // five runs on one runner image timed out here with no other trace).
      const t = await f.task(taskId);
      const events = (await f.eventsSince(from)).filter((e) => e.threadId === threadId || e.data?.taskId === taskId);
      const held = JSON.stringify({ state: t.state, queuedReason: t.queuedReason, recovery: t.recovery, result: t.result });
      const seen = events.map((e) => `${e.at} ${e.type}: ${e.summary}`).join("\n  ");
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n${taskId} now: ${held}\nits events since the cut:\n  ${seen}`);
    });
  check(fs.existsSync(wt), `the worktree is back at the same path ${wt}`);
  check(git(wt, "rev-parse", "HEAD") === pushed, `it is at the pushed ${pushed.slice(0, 7)}`);
  check(fs.readFileSync(`${wt}/REPORT.md`, "utf8") === "apples: 3\n", "the pushed report is in it");
  check(git(project.root, "rev-parse", `refs/heads/${branch}`) === pushed, `the local ${branch} is back at the pushed commit`);
  const note = f.messages(threadId).at(-1) ?? "";
  check(note.startsWith("fleetd: your worktree and its local branch were gone") && note.includes(`from origin/${branch}`), `the agent was told where its worktree came from:\n${note}`);
  check(note.includes("fleetd: your run was cut off"), `with the note its automatic resume carries:\n${note}`);
  check(f.sessionSummary(threadId)?.recreatedFrom === "remote", `the session says recreatedFrom remote: ${JSON.stringify(f.sessionSummary(threadId))}`);
  ok(`rebuilt from origin/${branch} at ${pushed.slice(0, 7)}; the agent's message began: "${note.split("\n")[0]!.slice(0, 90)}…"`);
  human.unchanged("after the rebuild");
}
