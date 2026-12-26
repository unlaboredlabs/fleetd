// What a bot on fleetd's computers needs of GitHub before it has a checkout: a repo's default branch as one is added, and
// one file at a branch. Each distinguishes GitHub refusing (`refused`, its status and words) from not answering (down,
// or its rate limit), which callers report to the person differently.
import type { Auth, Github } from "./client.ts";

type At = { github: Github; auth: Auth };

/** A repo's default branch; or the App not reaching it, GitHub refusing, or not answering. */
export type RepoRead = { branch: string } | { refused: string } | "unreached" | "unanswered";
/** A file's text, or none; or GitHub refusing, not answering, or the path not a plain file. */
export type FileRead = { contents?: string } | { refused: string } | "unanswered" | "unreadable";

/** GitHub's answer that isn't one: down, or a rate limit (a 429; a 403 with none of its limit left, or its secondary
 * limit's, which says when to come back in `retry-after` or names itself). Else a refusal. */
export function notAnswered(got: { status: number; headers: Headers; body?: unknown }): boolean {
  if (got.status === 429 || got.status >= 500) return true;
  if (got.status !== 403) return false;
  const said = (got.body as { message?: unknown } | null | undefined)?.message;
  return got.headers.get("x-ratelimit-remaining") === "0" || got.headers.has("retry-after") || (typeof said === "string" && /secondary rate limit/i.test(said));
}

/** A refusal in GitHub's own words: its status and message. */
const refusalOf = (got: { status: number; body: unknown }): string => {
  const said = (got.body as { message?: unknown } | null)?.message;
  return `HTTP ${got.status}${typeof said === "string" && said !== "" ? `: ${said}` : ""}`;
};

export async function repoRead({ github, auth }: At, repo: string): Promise<RepoRead> {
  try {
    const got = await github.send("GET", `${github.endpoints.api}/repos/${repo}`, { auth });
    if (got.status === 404) return "unreached";
    if (notAnswered(got)) return "unanswered";
    if (got.status >= 300) return { refused: refusalOf(got) };
    const branch = (got.body as { default_branch?: unknown } | null)?.default_branch;
    return typeof branch === "string" ? { branch } : "unanswered";
  } catch {
    return "unanswered";
  }
}

export async function fileRead({ github, auth }: At, repo: string, ref: string, path: string): Promise<FileRead> {
  try {
    const url = `${github.endpoints.api}/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`;
    const got = await github.send("GET", url, { auth });
    if (got.status === 404) return {};
    if (notAnswered(got)) return "unanswered";
    if (got.status >= 300) return { refused: refusalOf(got) };
    const body = got.body as { type?: unknown; encoding?: unknown; content?: unknown; size?: unknown } | null;
    // A folder, a link, or a file too large for GitHub to send in the answer.
    if (body?.type !== "file" || body.encoding !== "base64" || typeof body.content !== "string") return "unreadable";
    return { contents: Buffer.from(body.content, "base64").toString("utf8") };
  } catch {
    return "unanswered";
  }
}
