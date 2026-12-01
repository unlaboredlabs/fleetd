Check one finding on pull request {{prUrl}} at head {{headSha}}, and nothing else. Another reviewer said it blocks the PR:

{{finding}}

Is it real, and reachable on this head? Read the code it names (`gh pr diff {{prNumber}} --repo {{repo}}` and the files around it) and, when a quick test or command shows it, run it. Do not read the PR description or comments, and do not change, commit or push anything. Keep each command under 4 minutes and wait for it in the foreground.
Finish with the `report` tool: upheld, give the finding again in `findings` as blocking, with what you saw as its evidence; refuted, give `findings` empty. Either way the summary says why, in one or two sentences.
