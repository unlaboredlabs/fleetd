// The issues area's GitHub (index.ts `IssueGitHub`) on the train's reader: the hub's `gh`, as its App where the App is
// installed, with the train's rate-limit budget and its ETags, so a poll of a repo where nothing changed costs no call.
import type { GitHubIssueReads } from "../train/github.ts";
import type { IssueSeen, Labelling } from "./rules.ts";
import type { IssueGitHub } from "./index.ts";

export class GhIssues implements IssueGitHub {
  constructor(private readonly gh: GitHubIssueReads) {}

  labelledOpen(repo: string): Promise<IssueSeen[]> {
    return this.gh.labelledIssues(repo);
  }

  issue(repo: string, n: number): Promise<{ issue: IssueSeen; closedBy?: string } | undefined> {
    return this.gh.issue(repo, n);
  }

  labellings(repo: string, n: number): Promise<Labelling[]> {
    return this.gh.labellings(repo, n);
  }

  canWrite(repo: string, login: string): Promise<boolean> {
    return this.gh.canWrite(repo, login);
  }

  comment(repo: string, n: number, body: string): Promise<void> {
    return this.gh.commentOnIssue(repo, n, body);
  }

  async pullBody(repo: string, n: number): Promise<string> {
    return (await this.gh.pull(repo, n)).body ?? "";
  }

  async pullMerge(repo: string, n: number): Promise<{ sha?: string } | undefined> {
    const p = await this.gh.pull(repo, n);
    if (!p.merged) return undefined;
    return p.merge_commit_sha ? { sha: p.merge_commit_sha } : {};
  }

  setPullBody(repo: string, n: number, body: string): Promise<void> {
    return this.gh.setPullBody(repo, n, body);
  }
}
