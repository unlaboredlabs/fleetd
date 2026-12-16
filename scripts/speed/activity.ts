import { trainRepo } from "../../fleetd/src/hub/metrics/rows.ts";

type Kind = "push" | "pr_merge";
type Event = { after: string; timestamp: string; ref: string; activity_type: Kind };
export type Landing = { at: number; sha: string | null; repo: string; pr: number };

async function activity(repo: string, kind: Kind): Promise<Event[]> {
  const endpoint = `repos/${repo}/activity?ref=refs/heads/main&activity_type=${kind}&per_page=100`;
  const proc = Bun.spawn(["gh", "api", "--hostname", "github.com", "--paginate", "--slurp", endpoint], {
    stdout: "pipe", stderr: "ignore",
  });
  const pages = await new Response(proc.stdout).json();
  if (await proc.exited !== 0) throw Error("Activity unavailable");
  return pages.flat();
}

export function landingAudit(load = activity) {
  const cache = new Map<string, Event[]>();
  return async ({ at, sha, repo, pr }: Landing) => {
    const train = { pr, trainMs: at };
    const remote = trainRepo(repo);
    if (remote && /^[\w.-]+\/[\w.-]+$/.test(remote) && sha && /^[a-f0-9]{40}$/.test(sha)) {
      for (const kind of ["push", "pr_merge"] as const) {
        const key = `${remote}:${kind}`;
        if (!cache.has(key)) cache.set(key, await load(remote, kind).catch(() => []));
        const matches = cache.get(key)!.filter(event => event.ref === "refs/heads/main" && event.activity_type === kind && event.after === sha);
        if (!matches.length) continue;
        const githubMs = Date.parse(matches[0]!.timestamp);
        if (matches.length !== 1 || !Number.isFinite(githubMs)) break;
        return { ...train, activity: kind, githubMs, deltaMs: at - githubMs };
      }
    }
    return { ...train, activity: "unknown", githubMs: null, deltaMs: null };
  };
}
