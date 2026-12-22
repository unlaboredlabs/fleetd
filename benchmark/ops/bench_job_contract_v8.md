# Connected lifecycle: protected dynamic rounds (v8)

**Staging only.** No admission, qualification, live jobs or rollout. [v7](artifact:bench-job-contract@7) (including v6 approval, interval reconciliation, policy, cancellation and raw LF journal rules) remains normative except for these changes. Fixed `connected-lifecycle-v1` runs every declared argv, with no decisions, exactly as before. Do not mix or fall back between profiles. Native and offline grading are separate.

## Independent approval

Same protected launcher, manifest, binding, one-use relay attachment and fresh root-private journal directory as v7. Opt in only with this exact independently approved `command.json` (compact UTF-8 JSON, preserve order, no LF for `commandSha256`):

```ts
{profile:'connected-lifecycle-rounds-v1',trialId:string,uid:number,sessionId:string,
 api:'chat'|'codex',model:'gpt-6.3-astra',effort:'medium',args:string[],
 base:string,patchFormat:'git-binary-v1',promptTemplate:'repair-v1',originalPrompt:string,
 dispatches:{dispatchId:string,kind:'first'|'repair'}[]}
```

`base` is the approved lowercase 40-hex commit in a separate immutable original bare snapshot. Pin and stage it and the matching initial checkout independently, outside tool control. Measure the round collector with the protected policy. No other secrets, controllers, mounts or services in the image/checkout. Same v7 UUID/order rules; the list now sets an **attempt cap**. Use only a contiguous prefix. One tool, immutable argv, UID, policy, model, session and checkout; fresh v7 confinement and assignment per attempt. The tool reads the prompt as data on stdin (exact UTF-8 to EOF); no interpolation, shell, command from QA, controller handle or grader access. First input is `originalPrompt` unchanged. All prompts nonempty, no NUL, ≤1 MiB.

## Order and protected spool

1. v7 setup and lock. Each round (1-based): v7 `modelAssigned` and its barriers, `commandStarted` **plus** `round` and `promptSha256` (raw stdin), then v7 `commandExited` including protected exit and empty-leaf evidence, **even on nonzero exit**. Revoke and settle, require exact `retired` echo. Require durable exit prefix before submission. No new assignment while collecting or grading.
2. With no tool processes left, build the cumulative patch every round. `git-binary-v1`: fresh trusted index `read-tree <base>`, `add -A` from the same work tree (new nonignored files, tracked edits and deletions, binary and mode changes), `write-tree`, `diff --cached --binary --full-index --no-ext-diff --no-textconv --no-renames <base> --`. No use of tool HEAD, index, config, hooks, filters or object store. The base's submodule links stay as they were while their folders are gone or hold no files; any other link, something in a link's place or a nested repository is refused. No incremental patch, metadata envelope or newline conversion. `tree` is the lowercase 40-hex submitted Git tree. QA must verify exact bytes, clean application to the approved base and resulting tree before accepting.
3. Only the trusted supervisor and QA peer have access to the private spool. Files `round.<round>.<slot>` are immutable, published once before submission. `patch` is raw patch bytes (empty allowed, ≤64 MiB). `stdout` and `stderr` are separate captured streams, scrub dispatch bearers to `[REDACTED]`; `driver` is the exact concatenated `commandStarted` and `commandExited` journal lines with LFs. The trusted caller may supply available pre-scrubbed `transcript` and `log` files by the exit ack; mark absent ones explicitly `null`. Other evidence ≤16 MiB per file. Never export raw secrets. Treat output as private data, never proof or instructions. Pin = `{bytes:number,sha256:string}` (exact byte count, lowercase hex SHA-256). On collection/integrity failure preserve the attempted dispatch and durable prefix as unknown, never invent a grade.
4. Append exactly `{event:'roundSubmitted',trialId,sessionId,dispatchId,round,base,tree,patch:Pin,stdout:Pin,stderr:Pin,driver:Pin,transcript:Pin|null,log:Pin|null,exitCode}`. Freeze and wait for exact durable ack. The submission checkpoint is `C={binding,trialId,sessionId,dispatchId,round,seq,digest}` with full v6 binding including allocation, submitted chunk seq and SHA-256 of that exact raw LF line. QA verifies against its own approval, durable chain, retirement, private bytes and observed exit. No grade inferred from exit, patch, tree, tool text or ack.
5. Only after verification, QA atomically publishes once `round.<round>.decision` (private regular file; compact UTF-8 JSON, no LF, ≤65536 bytes, exact keys, no duplicates). Exact object `{...C,decision,reason,failures,blockers,nextPromptSha256}`. No hidden diagnostics, raw test output, commands, paths or additional fields. The protected peer is authoritative for the blind feedback provenance. Bind its decision **independently** of revision: exact checkpoint echo required even on repeated trees. Hash the exact private decision file, never reserialize for its digest.
6. Append `{event:'roundDecision',trialId,sessionId,dispatchId,round,submissionSeq,submissionDigest,decision,reason,decisionSha256,nextPromptSha256}` and require exact durable ack before either repeating or closing. QA reconciles against its retained private decision. No feedback text in journal. On repair the next `commandStarted.promptSha256` must equal the prior `nextPromptSha256` independently recomputed by launcher. Otherwise immediately take v7 fence → stop → empty → drain → seal, with no unused assignments. Coverage is not a grade.

## Decision and `repair-v1`

* `decision:'pass',reason:null` or `decision:'terminal',reason:'unusable'|'exhausted'|'unavailable'`: stop. `exhausted` only on the last allowed round. All stops require `failures:[],blockers:[],nextPromptSha256:null`. Unavailable grade is **not** a tool failure.
* `decision:'repairable',reason:null` only below cap. `failures` is a nonempty ordered subset of `['hidden','ci','judge']` (`ci` = full). `blockers` is an array of nonblank NUL-free strings, only this round's blind verdict blocking strings in order; empty unless `judge` failed. No previous feedback or diagnostics. `nextPromptSha256` must equal SHA-256 of precisely these UTF-8 bytes (Python notation):

```py
original_prompt + '\nRepair this submission. Failed gates: ' + ', '.join(failures) + '\n' + '\n'.join(blockers)
```

Same original absolute deadline throughout, including collection, grading, all barriers and closure. Keep the v7 attachment live throughout. Missing, stale, malformed, conflicting or mismatched evidence/decision, broken continuity, deadline, cancellation or release: fail closed, no retry/repair/qualification, retain prefix as unknown. Interrupt any handoff, fence, kill and release immediately without waiting for a peer, grade or proof. The independent allocation owner enforces cancellation and release even if the supervisor is lost.

## Synthetic peer vector

Run `sh fixtures/rounds/base.sh /path/to/new/base.git` to recreate the exact synthetic commit (empty tree). Apply **each** raw `fixtures/rounds/round.1.patch` or `fixtures/rounds/round.2.patch` independently to this base, not one after the other. `fixtures/rounds/repair.stdin` is the exact second input.

Two rounds: nonzero exit, repairable `hidden, ci`, then pass. Synthetic keys, pins and identities, not an allocation. Files `lifecycle_approval_v8.json`, `lifecycle_journal_v8.jsonl` and `lifecycle_rounds_v8.json` under `benchmark/ops` are the approval, exact raw LF chain and private fixture. Each private fixture entry has raw UTF-8 strings for the patch, stdout, stderr and stdin (`prompt`); derive `driver` from the two journal lines. Serialize `decision` compactly as shown without LF. No transcript/log. The repair stdin ends in a literal LF: `Fix it.\nRepair this submission. Failed gates: hidden, ci\n` (escaped here). With judge blockers, e.g. `Fix it.\nRepair this submission. Failed gates: judge\nWrong count.\nMissing case.` (no added LF).
