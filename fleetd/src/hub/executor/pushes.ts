// The branches a session's finished command pushed to, read off its words and git's: what says who works on a PR now
// (../train/pushes.ts).
import { parseRepo, shortRemote } from "../../shared/git_host.ts";
import type { ThreadItem } from "../../shared/sessions.ts";

/** A branch pushed to, when, and its repo where the output still says it. */
export type Push = { branch: string; repo?: string; atMs: number };

/** git's line for a branch it updated or made: `ab12..cd34  HEAD -> name`, `+ ab12...cd34 …`, `* [new branch] …`. */
const UPDATED = /^\s*(?:[+*]\s+)?(?:[0-9a-f]{4,}\.{2,3}[0-9a-f]{4,}|\[new branch\])\s+\S+ -> (\S+)/;
const COMMAND = /(?:^|[;&|(\n]|\b(?:do|then|else)\s)\s*(?:[A-Z_]+=\S+\s+|timeout\s+\S+\s+)*git(?:\s+-[cC]\s+\S+)*\s+push\b([^\n;&|)]*)/g;
/** Any push in a command, however git was called, for telling whose output is whose. */
const ANY_PUSH = /\bgit\b[^\n;&|)]*?\spush\b([^\n;&|)]*)/g;
/** A push that only tries: git prints the very lines of a real one. */
const DRY_RUN = /(?:^|\s)["']?(?:-[46dfquv]*n[46dfquv]*|--dr[a-z-]*)(?=["'\s]|$)/;
/** Pushes that update no branch of the kind meant here. */
const OTHER_PUSH = /^(?:-d|--delete|--tags|--mirror|--all|--prune)$/;
const BRANCH = /^[A-Za-z0-9_][\w./-]*$/;

/** The branches a push's own words name, for one that printed nothing (`-q`, its output sent elsewhere). */
function named(command: string): string[] {
  return [...command.matchAll(COMMAND)].flatMap(([, rest]) => {
    if (DRY_RUN.test(rest!)) return [];
    const words = rest!.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
    const end = words.findIndex((w) => /^\d*[<>]/.test(w));
    const args = end < 0 ? words : words.slice(0, end);
    if (args.some((w) => OTHER_PUSH.test(w))) return [];
    const [, ...refs] = args.filter((w, i) => w !== "" && !w.startsWith("-") && args[i - 1] !== "-o");
    return refs.flatMap((ref) => {
      const [from, to = from] = ref.replace(/^\+/, "").split(":");
      const branch = to!.replace(/^refs\/heads\//, "");
      return from && branch !== "HEAD" && !branch.startsWith("refs/") && BRANCH.test(branch) ? [branch] : [];
    });
  });
}

/** The branches a finished command pushed to. */
export function pushesOf(item: Pick<ThreadItem, "status" | "kind" | "updatedAt" | "completedAt">): Push[] {
  if (item.kind.type !== "command" || item.status === "running" || !/\bpush\b/.test(item.kind.command)) return [];
  const { output = "", exitCode } = item.kind;
  const command = item.kind.command.replace(/\\\n/g, " ");
  const atMs = Date.parse(item.completedAt ?? item.updatedAt);
  if (!Number.isFinite(atMs)) return [];
  const tried = [...command.matchAll(ANY_PUSH)].map(([, rest]) => DRY_RUN.test(rest!));
  let found: (Push & { nth: number })[] = [];
  let nth = -1;
  let repo: string | undefined;
  let fetched = false;
  for (const line of output.split("\n")) {
    const at = /^\s*(To|From) (\S+)/.exec(line);
    if (at) {
      fetched = at[1] === "From";
      if (!fetched) nth++;
      repo = fetched ? undefined : parseRepo(shortRemote(at[2]!))?.toLowerCase();
      continue;
    }
    const branch = fetched ? undefined : UPDATED.exec(line)?.[1];
    if (branch) found.push({ branch, ...(repo ? { repo } : {}), atMs, nth });
  }
  // With a dry run among them, only what git printed for a real push counts, and nothing when the two don't pair up.
  if (tried.includes(true)) found = nth + 1 === tried.length ? found.filter((p) => !tried[p.nth]) : [];
  if (found.length || item.status !== "completed" || (exitCode ?? 0) !== 0 || /Everything up-to-date|^\s*! \[|^(?:fatal|error):/m.test(output)) return found.map(({ nth: _, ...push }) => push);
  return named(command).map((branch) => ({ branch, atMs }));
}
