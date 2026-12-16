# Score a set of orders

Run `bun scripts/speed/report.ts < private-manifest.json` from the repo root, with
`PLANETSCALE_ADMIN_URL` supplied by the workspace. The script runs only reads in a
read-only PostgreSQL transaction. Keep the manifest outside the repo. Use one
workspace and one arm per invocation, with attempts in the same task × repeat
order for each arm. The JSON output identifies rows by position only.

```json
{
  "team": "<workspace UUID>",
  "attempts": [{
    "order": "W1",
    "capMs": 10800000,
    "endMs": 1796094000000,
    "gradeQueues": [],
    "grade": {
      "correctSha": "<first independently verified merged commit>",
      "passMs": 1796093000000,
      "hidden": true,
      "full": null,
      "missed": 0,
      "reverts": 0,
      "lost": 0
    }
  }]
}
```

`endMs` is the attempt cutoff including repairs, `passMs` the whole-task pass
time, both Unix milliseconds. The request starts at the order's recorded request
unless the harness supplies `requestMs`. `capMs` is the fixed deadline duration.
Supply excluded grading queues as `[startMs, endMs]` pairs in Unix milliseconds
(`[]` or omitted for none). Each clock stops only for the union of waits up to
its own endpoint. Raw landing timestamps and worker usage do not change.
Only score after the metrics and runner spans have arrived.

Graded sets use only the workspace train's merge records for that team and
order. After the database transaction, the script uses `gh api` with read access
to the trial repos to cross-check each full merged SHA against `after` on
`refs/heads/main` (first `push`, then `pr_merge`). Each row's `landings` lists
PR number, `trainMs`, activity type, `githubMs` from the event timestamp, and
`deltaMs` (train minus GitHub). Missing, ambiguous or unavailable matches are
`unknown`; investigate before accepting the result. The audit never substitutes
Git commit time or changes the train clock. Use `--activity` to opt ungraded
history into the same train-only audit; otherwise history includes manual
fleetd landings and makes no GitHub calls.

- The independent grader supplies the first accepted **merge** SHA (not a PR head),
  hidden/full outcomes and audited counts of missed blockers, reverts and lost
  edits. Use `null` for unobserved audit fields. For a graded failure use
  `correctSha: null` and `passMs: null`. Omit `grade` entirely for ungraded
  history: observed landings alone never count as correct. The report doesn't
  infer equal quality from a merge or override the independent grade.
- Durations are minutes. Observed clocks cover actual landings; capped clocks
  charge failures and late completions the deadline. p50/p90 interpolate between
  adjacent sorted observations. Rounds count distinct PR + verdict SHA; send-backs
  count `needs_rebase` waits, not automatic rebases. Their minutes are the union
  across changes. `lines` sums additions and deletions across landed PRs.
- Worker minutes sum run envelopes, including overlaps, not CPU usage. Worker
  tokens and estimated USD cover task threads, including previous sessions,
  reviewers and failures, not the lead or external judges. `inferredModels` counts
  legacy runs priced with the profile rather than a recorded model. `missing`
  counts incomplete or unpriced runs and `missingThreads` counts sessions without
  runs in the window. Row totals then show observed usage only. `perSuccess` is
  withheld for incomplete coverage, ungraded sets or zero successes. Check results
  against the harness ledger for dropped spans and charges not visible to the hub.

Run `bun test scripts/speed/report.test.ts` for deterministic, offline tests.
