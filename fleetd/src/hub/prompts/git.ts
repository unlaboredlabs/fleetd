import { type GitTools, gitWords } from "../../shared/git_agent.ts";

// Adapt only the instructions, before filling in a person's brief, bot name or memory. Older pinned
// templates keep their placeholders. The batch notice and issue-closing rule are specific to GitHub.
export function gitInstructions(template: string, git: GitTools): string {
  const { name, open, view } = gitWords(git.host);
  return template
    .replace(/^(- )?A PR the merge train landed in a batch .*$/m, (_line, item = "") => git.access === "read" ? `${item}${view}` :
      `${item}${name} PRs merge one at a time. ${git.access === "lead" ? "Writers push with git and open PRs with pull_request." : view}`)
    .replace(/^- In a PR description, name another PR .*\n/m, "")
    .replace("With a GitHub origin, push and open a ready PR", open)
    .replace("`gh pr create --base <the branch below>`", "`pull_request` with base set to the branch below")
    .replace("If `gh` or `git push`", "If `git push`")
    .replace("`GH_TOKEN`", "`FLEETD_GIT_TOKEN`")
    .replace("approval on GitHub", `approval on ${name}`)
    .replace("polling GitHub", `polling ${name}`);
}
