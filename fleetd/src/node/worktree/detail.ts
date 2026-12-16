import type { FileDelta, SessionChanges } from "../../shared/sessions.ts";

type Git = (args: string[]) => Promise<string>;

function stats(text: string): FileDelta[] {
  return text.split("\0").flatMap((line) => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    return match ? [{ path: match[3]!, added: Number(match[1]) || 0, removed: Number(match[2]) || 0 }] : [];
  });
}

const options = ["--no-ext-diff", "--no-textconv", "--no-renames"];

async function symbols(git: Git, range: string[], files: FileDelta[]): Promise<void> {
  const small = files.filter((file) => file.added + file.removed > 0 && file.added + file.removed <= 200).slice(0, 8);
  if (!small.length) return;
  const patch = await git(["--literal-pathspecs", "diff", ...options, "-U0", ...range, "--", ...small.map((file) => file.path)]).catch(() => "");
  let current: FileDelta | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) current = undefined;
    if (line.startsWith("+++ b/")) current = small.find((file) => file.path === line.slice(6).trimEnd());
    if (!current || (current.symbols?.length ?? 0) >= 3 || !/^(?:@@ |[+-])/.test(line)) continue;
    const name = /\b(?:function|class|interface|type|def|fn|func|struct|enum|const)\s+([A-Za-z_$][\w$]{0,63})\b/.exec(line)?.[1];
    if (name && !current.symbols?.includes(name)) (current.symbols ??= []).push(name);
  }
}

export async function changeDetail(git: Git, baseRef: string, head = "HEAD"): Promise<Pick<SessionChanges, "paths" | "diff" | "upstream">> {
  const sha = (await git(["rev-parse", "--verify", baseRef])).trim();
  const base = (await git(["merge-base", sha, head])).trim();
  const range = head === "HEAD" ? [base] : [base, head];
  const numstat = ["diff", ...options, "--numstat", "-z"];
  const [ours, untracked, upstream] = await Promise.all([
    git([...numstat, ...range, "--"]),
    head === "HEAD" ? git(["ls-files", "--others", "--exclude-standard", "-z"]) : "",
    base === sha ? "" : git([...numstat, base, sha, "--"]),
  ]);
  const diff = stats(ours);
  const paths = new Set([...diff.map((file) => file.path), ...untracked.split("\0").filter(Boolean)]);
  const landed = stats(upstream).filter((file) => paths.has(file.path));
  const [history] = await Promise.all([
    landed.length ? git(["rev-list", "--first-parent", "--max-count=100", `${base}..${sha}`, "--"]).catch(() => "") : "",
    symbols(git, range, diff),
    symbols(git, [base, sha], landed),
  ]);
  return { paths: [...paths].sort(), diff, upstream: { sha, diff: landed, commits: history.split("\n").filter(Boolean) } };
}
