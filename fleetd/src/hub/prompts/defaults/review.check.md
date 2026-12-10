Check these blocking findings on pull request {{prUrl}} at head {{headSha}}, and nothing else. Another reviewer said each blocks the PR:

{{finding}}

For each finding id, check whether it is real, reachable on this head, inside the brief's goal, and not something CI already checks (types, lint, tests, build). Read the code it names (`gh pr diff {{prNumber}} --repo {{repo}}` and the files around it) and, when a quick test or command shows it, run it. If two findings describe the same underlying bug, note the later id with `duplicateOf` pointing to the earlier id. Do not read the PR description or comments, and do not change, commit or push anything. Keep each command under 4 minutes and wait for it in the foreground.
Finish with the `report` tool: pass one entry per finding id in `checks` (`id`, `verdict`: `"upheld"` or `"refuted"`, `blocking`: true or false, `evidence`: what you saw, plus `duplicateOf` when it is the same bug as an earlier id, `outOfScope: true` if real but outside the brief's goal, and `repro` when a test proved it). Put a one- or two-sentence overview in `summary`.
