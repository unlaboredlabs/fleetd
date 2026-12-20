// Offline examples for Shipping, History and the finished review opened from History's Agent finished row.
// Keep the priority examples (#21 and #22) first in line. Nothing is submitted to the train or GitHub.
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Factory } from "./kit.ts";

export function seedReviewExamples(db: DatabaseSync, f: Factory, workstreamId: string, repo: string) {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const startedAt = new Date(now - 45_000).toISOString();
  const { machineId, projectId } = f.ref;
  const pr = `https://github.com/${repo}/pull/23`;
  const headSha = "3".repeat(40);
  const change = db.prepare("INSERT INTO changes (repo, pr_number, state, machine_id, project_id, train_order, data) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const pulls = [
    { number: 23, title: "Set a low-stock threshold", state: "OPEN", headRefOid: headSha, headRefName: "stock-threshold" },
    // GitHub closes a batch member without a merge commit of its own.
    { number: 24, title: "Send each alert once", state: "CLOSED", headRefOid: "4".repeat(40), headRefName: "alert-deduplication" },
    // PHONE_LAB_MERGES: two weeks of merges, for the bot's Info page.
    ...(process.env.PHONE_LAB_MERGES === undefined ? [] : [
      "Barcode scans work offline", "Supplier import keeps SKU order", "Counts sync across warehouses", "Reorder points per location",
      "Faster stock search", "Bulk edit for prices", "Show the last count's date", "Low-stock digest every morning", "Fix rounding in unit costs",
      "Archive old suppliers", "CSV export keeps column order", "Undo for a stock adjustment", "Warehouse filter on reports", "Label printing on iPad",
      "Track who changed a count", "Expiry dates on batches", "Transfers between locations", "Quicker first load",
    ].map((title, i) => {
      const days = [0, 0, 0, 1, 1, 2, 2, 2, 2, 3, 4, 5, 6, 6, 8, 9, 11, 13][i] ?? 0;
      const when = new Date(now - days * 86_400_000 - (i + 1) * 47 * 60_000).toISOString();
      return { number: 30 + i, title, state: "MERGED", headRefOid: String(i % 10).repeat(40), headRefName: `merge-${String(i)}`, mergedAt: when, closedAt: when };
    })),
  ].map((pull) => ({ createdAt: at, updatedAt: at, ...pull, ...("mergedAt" in pull ? { updatedAt: pull.mergedAt } : {}), baseRefName: "main", body: "Low-stock alerts." }));

  // Only the PR views' two read commands, in the lab's own bin directory. Never fall through to a real gh.
  fs.writeFileSync(path.join(f.dir, "bin", "gh"), `#!/usr/bin/env node
const args = process.argv.slice(2);
const pulls = ${JSON.stringify(pulls)};
if (args[0] === "api" && args[1] === "graphql" && args[3]?.includes("pullRequests(states:")) {
  const nodes = pulls.filter(p => args[3].includes("[OPEN]") ? p.state === "OPEN" : p.state !== "OPEN");
  console.log(JSON.stringify({data: {repository: {pullRequests: {nodes, pageInfo: {hasNextPage: false}}}}}));
} else if (args[0] === "pr" && args[1] === "view" && args[4] === "${repo}") {
  const pull = pulls.find(p => p.number === Number(args[2]));
  if (!pull) process.exit(1);
  const reviews = pull.number === 23 ? [{author: {login: "dana"}, state: "CHANGES_REQUESTED", body: "Check the zero-stock case.", submittedAt: pull.updatedAt, commit: {oid: pull.headRefOid}}] : [];
  console.log(JSON.stringify({...pull, reviews}));
} else process.exit(1);
`, { mode: 0o755 });

  for (const pull of pulls) {
    const state = pull.number === 23 ? "reviewing" : "merged";
    const n = pull.number - 20;
    change.run(repo, pull.number, state, machineId, projectId, n, JSON.stringify({
      changeId: `X${n}`, projectRef: f.ref, repo, prNumber: pull.number, prUrl: `https://github.com/${repo}/pull/${pull.number}`,
      branch: pull.headRefName, workstreamId, headSha: pull.headRefOid, patchId: pull.headRefOid, state, reviews: [],
      ...(state === "merged" ? { mergedSha: "c".repeat(40) } : {}), createdAt: at, updatedAt: at,
    }));
  }

  const title = "Review the low-stock threshold";
  const threadRef = { machineId, threadId: "stock-review" };
  const slot = { model: "claude-opus-5-5", effort: "high" };
  const tail = "No new findings on the threshold change.";
  const task = db.prepare("INSERT INTO tasks(machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES (?, ?, ?, 'done', ?, ?, '')")
    .run(machineId, projectId, workstreamId, threadRef.threadId, at);
  const taskId = `T${task.lastInsertRowid}`;
  db.prepare("UPDATE tasks SET data = ? WHERE n = ?").run(JSON.stringify({
    taskId, projectRef: f.ref, workstreamId, title, kind: "review", pr, prompt: title, profile: "medium", state: "done", attempt: 1,
    threadRef, createdAt: startedAt, startedAt, endedAt: at, result: { status: "done", tail, at, prUrl: pr },
  }), task.lastInsertRowid);
  db.prepare("INSERT INTO threads(machine_id, thread_id, project_id, last_progress_at, data) VALUES (?, ?, ?, ?, ?)")
    .run(machineId, threadRef.threadId, projectId, at, JSON.stringify({
      ...threadRef, ...slot, projectId, title, status: "completed", stale: true, asOf: at, lastProgressAt: at, headline: tail, latestMessageTail: tail,
    }));

  db.prepare("INSERT INTO task_steps(machine_id, thread_id, task_id, ended_ms, steps) VALUES (?, ?, ?, ?, ?)")
    .run(machineId, threadRef.threadId, taskId, now, JSON.stringify([
      { kind: "message", id: "stock-check", role: "assistant", text: "I’ll check the zero-stock case.", at: startedAt },
    ]));

  // PHONE_LAB_MERGES: a writer that failed, for the reason its row on the bot's Info page gives.
  if (process.env.PHONE_LAB_MERGES !== undefined) {
    const failed = { machineId, threadId: "stock-failed" };
    const why = "Push refused: main is protected";
    const row = db.prepare("INSERT INTO tasks(machine_id, project_id, workstream_id, state, thread_id, ended_at, data) VALUES (?, ?, ?, 'failed', ?, ?, '')")
      .run(machineId, projectId, workstreamId, failed.threadId, at);
    db.prepare("UPDATE tasks SET data = ? WHERE n = ?").run(JSON.stringify({
      taskId: `T${row.lastInsertRowid}`, projectRef: f.ref, workstreamId, title: "Ship the stock export", kind: "write", prompt: "Ship the stock export",
      profile: "medium", state: "failed", attempt: 1, threadRef: failed, createdAt: startedAt, startedAt, endedAt: at, result: { status: "failed", tail: why, at },
    }), row.lastInsertRowid);
    db.prepare("INSERT INTO threads(machine_id, thread_id, project_id, last_progress_at, data) VALUES (?, ?, ?, ?, ?)")
      .run(machineId, failed.threadId, projectId, at, JSON.stringify({
        ...failed, ...slot, projectId, title: "Ship the stock export", status: "failed", stale: true, asOf: at, lastProgressAt: at, headline: why, latestMessageTail: why,
      }));
  }

  const report = { taskId, prHeadSha: headSha, model: slot.model, blocking: 0, nonBlocking: 0 };
  const verdict = db.prepare("INSERT INTO review_verdicts(task_id, pr_key, sha, blocking, at_ms, data) VALUES (?, ?, ?, 0, ?, ?)")
    .run(taskId, pr.slice("https://".length), headSha, now, JSON.stringify({ ...report, summary: tail, findings: [], resolved: [{ id: "M1", status: "fixed" }] }));
  const finding = { bucket: "must", claim: "A zero threshold triggers repeated alerts.", by: "Opus 5.5" };
  const plan = { headSha, patchId: headSha, slots: [{ ...slot, taskId, reportId: verdict.lastInsertRowid }, slot], earlier: [{ ...finding, id: "M1", why: "reviewer" }] };
  const snapshot = {
    verdict: "reviewing", line: "Review in progress.", short: "Reviewing", round: 2, rounds: 3,
    lanes: ["approved", "reviewing"].map((verdict) => ({ company: "Claude", model: "Opus 5.5", verdict })), findings: [{ ...finding, state: "open" }],
  };
  db.prepare("INSERT INTO review_councils(change_id, round, plan, snapshot, updated_ms) VALUES ('X3', 2, ?, ?, ?)")
    .run(JSON.stringify(plan), JSON.stringify(snapshot), now);
  const event = db.prepare("INSERT INTO events(created_ms, type, machine_id, data) VALUES (?, ?, ?, ?)");
  for (const e of [
    { type: "review.verdict", summary: `${taskId} review verdict: 0 blocking, 0 non-blocking`, data: { ...report, workstreamId, pr } },
    { type: "task.completed", summary: `${taskId} completed: ${title}`, data: { taskId, workstreamId } },
  ]) event.run(now, e.type, machineId, JSON.stringify({ ...e, ...f.ref, threadId: threadRef.threadId, at }));
}
