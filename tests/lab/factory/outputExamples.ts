import type { DatabaseSync } from "node:sqlite";
import { ORIGIN_URL } from "./project.ts";

const minute = 60_000;
const day = 1440 * minute;

export function seedFactoryOutput(db: DatabaseSync, ref: { machineId: string; projectId: string }, title: string) {
  if (title !== "inventory" && title !== "storefront" && title !== "docs") return;
  const repo = `github.com/acme/${title}`;
  const today = Math.floor(Date.now() / day) * day;
  const coverage = db.prepare(`INSERT INTO metric_repos (repo, host, default_branch, backfilled_ms) VALUES (?, ?, 'main', ?)
    ON CONFLICT(repo) DO UPDATE SET backfilled_ms = excluded.backfilled_ms`);
  coverage.run(repo, "github", today - 180 * day);
  if (title === "inventory") {
    const origin = new URL(ORIGIN_URL);
    coverage.run(`${origin.host}${origin.pathname.replace(/\.git$/, "")}`, "git", today - 180 * day);
  }
  const merge = db.prepare(`INSERT INTO metric_merges
    (repo, unit_key, machine_id, project_id, pr_number, merged_ms, route, change_id, requested_ms, requested_basis, pr_created_ms, title, src)
    VALUES (?, ?, ?, ?, ?, ?, 'train', ?, ?, 'source', ?, ?, 'event')`);
  const stages = db.prepare(`INSERT INTO metric_pipeline
    (change_id, repo, pr_number, merged_ms, known, review_ms, back_ms, queue_ms, ci_ms, merge_ms, conflicts, red_ci, reviews, blocking, runs)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 0, 0, ?, ?, '[]')`);
  const topics = title === "inventory" ? ["Group low-stock alerts", "Refresh warehouse counts", "Validate reorder limits"]
    : title === "storefront" ? ["Improve mobile checkout", "Recalculate cart totals", "Show estimated delivery dates"] : ["Update the quickstart"];
  const firstChange = title === "inventory" ? 1000 : title === "storefront" ? 2000 : 3000;
  let pr = 100;
  for (let age = 180; age >= 1; age--) {
    const count = title === "docs" ? (age % 28 === 4 ? 1 : 0) : 2 + age % 3;
    for (let index = 0; index < count; index++) {
      const merged = today - age * day + (10 + 3 * index) * 60 * minute;
      const review = (12 + age + index * 6) * minute;
      const fixes = index === 1 ? 34 * minute : 0;
      const queue = (age % 14 === 4 ? 315 : 6 + index) * minute;
      const checks = (title === "inventory" ? 16 : 9) * minute;
      const opened = merged - review - fixes - queue - checks - minute;
      const requested = opened - (25 + age % 7 * 5 + index * 11) * minute;
      pr++;
      const change = `X${firstChange + pr}`;
      merge.run(repo, `pr:${pr}`, ref.machineId, ref.projectId, pr, merged, change, requested, opened, topics[pr % topics.length]!);
      stages.run(change, repo, pr, merged, review, fixes, queue, checks, minute, fixes ? 2 : 1, fixes ? 1 : 0);
    }
  }
}
