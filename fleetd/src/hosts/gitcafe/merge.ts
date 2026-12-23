import { type HostCode, type HostMerge, type MergeOutcome, UNSUPPORTED } from "../../hub/train/host_types.ts";
import { landedAs } from "../../hub/train/host_rules.ts";
import { isRed } from "../../hub/train/rules.ts";
import type { MergedPull } from "../../hub/work/landing_rules.ts";
import { type Api, ensure, name, number, oid, one, part, pr, root, row } from "./api.ts";
import { readChecks } from "./checks.ts";
import { actor, detail, details } from "./pulls.ts";
import { rules } from "./rules.ts";

const refused = (message: string, status = 409): MergeOutcome => ({ kind: "refused", status, message });
/** The merge was submitted, and GitCafe may have taken it all the same. */
const unclear = (o: MergeOutcome): MergeOutcome => (o.kind === "refused" ? { ...o, unclear: true } : o);

async function merged(api: Api, repo: string, since: number, sha?: string) {
  const pulls: { updated: number; value: MergedPull }[] = [];
  for await (const d of details(api, repo, "merged")) {
    const p = d.pull;
    const updated = Date.parse(d.updated);
    if (updated < since || (sha && p.merge_commit_sha !== sha)) continue;
    pulls.push({
      updated,
      value: {
        number: p.number,
        mergedAt: p.merged_at!,
        mergeSha: p.merge_commit_sha!,
        createdAt: p.created_at!,
        base: p.base.ref,
        head: p.head.ref,
        authorBot: actor(d.raw.author).bot,
      },
    });
  }
  return pulls.sort((a, b) => b.updated - a.updated).map((p) => p.value);
}

export function mergeApi(api: Api, code: HostCode): HostMerge {
  return {
    async merge(repo, n, sha, _message, method = "squash", base) {
      if (!base) return refused("GitCafe needs the checked base commit");
      const d = await detail(api, repo, n);
      const path = pr(repo, n) + "/merge";
      const headOid = oid(sha),
        baseOid = oid(base.sha);
      // A transport failure can mean that publication succeeded. Only the exact
      // source *and* previous target of this PR can settle an uncertain outcome.
      async function reconcile(why: string, status?: number): Promise<MergeOutcome> {
        const { raw, pull } = await detail(api, repo, n);
        if (
          raw.id === d.id &&
          pull.merged &&
          raw.mergeRoute === "native" &&
          pull.base.ref === base!.ref &&
          raw.mergeSourceOid === headOid &&
          raw.mergeTargetOidBefore === baseOid
        ) {
          return { kind: "merged", sha: oid(pull.merge_commit_sha) };
        }
        return refused(why, status);
      }
      if (d.pull.head.sha !== sha || d.pull.base.ref !== base.ref || d.pull.base.sha !== baseOid || d.state !== "open")
        return reconcile("Pull request head or base changed");
      if (d.pull.draft || d.raw.mergeRoute !== "native") return refused("Not a ready native GitCafe pull request");
      const policy = await rules(api, repo, base.ref);
      if (policy.bypass) return refused("The GitCafe installation can bypass branch rules", 403);
      if (policy.approvals) return refused("An independent approval is required");
      if (!policy.methods.includes(method)) return refused("Disallowed merge strategy");
      if (policy.required.size) {
        const checks = await readChecks(api, repo, sha, policy);
        for (const [context, reporters] of policy.required) {
          const matching = checks.filter((c) => c.name === context);
          const pins = [...reporters].filter(Boolean);
          if (!matching.length && pins.length) return refused(`Cannot verify ${context} from the pinned app ${pins.join(", ")}`);
          if (!matching.length || matching.some((c) => c.status !== "completed" || isRed(c))) return refused(`Waiting for ${context}`);
        }
      }

      // Exactly one submission. Only GET is repeated, including after a timeout.
      try {
        const answer = await api.call("POST", path, {
          requestId: crypto.randomUUID(),
          expectedVersion: d.version,
          headOid,
          baseOid,
          strategy: method,
        });
        if (answer.status !== 200 && answer.status !== 202) {
          const out = await reconcile("GitCafe refused the merge", answer.status);
          return answer.status >= 500 ? unclear(out) : out;
        }
        let op = row(answer.body);
        const id = name(op.id);
        for (let reads = 0; ; reads++) {
          ensure(op.id === id);
          if (op.state === "completed") {
            ensure(
              (reads > 0 || answer.status === 200) &&
                op.failure === undefined &&
                op.reason === undefined &&
                op.providerFailure === undefined &&
                op.providerRefusal === undefined,
            );
            return { kind: "merged", sha: oid(op.resultOid) };
          }
          if (op.state === "failed") return reconcile("GitCafe merge failed");
          ensure(op.state === "accepted" && reads < 30);
          if (reads) await Bun.sleep(1000);
          op = await api.get(path + "/" + part(id));
        }
      } catch {
        return unclear(await reconcile("Could not confirm the GitCafe merge"));
      }
    },
    async landed(repo, n, sha, base) {
      const { raw, pull } = await detail(api, repo, n);
      // Only a merge of GitCafe's own names what it merged, and onto which commit.
      const native = pull.merged && raw.mergeRoute === "native";
      const head = native ? { sha: oid(raw.mergeSourceOid) } : pull.head;
      return landedAs(repo, { sha, base }, { ...pull, head, on: native ? oid(raw.mergeTargetOidBefore) : undefined });
    },
    // GitCafe chooses the actual commit text. These are the PR's suggested words.
    async squashMessage(_repo, pull) {
      return [name(pull.title), pull.body ?? ""];
    },
    async updateBranch() {
      return UNSUPPORTED;
    },
    async mergeInto() {
      return UNSUPPORTED;
    },
    async revertPull() {
      return UNSUPPORTED;
    },
    // /refs/creations/ has no published request schema.
    async createBranch() {
      return UNSUPPORTED;
    },
    async deleteBranch(repo, branch) {
      const expectedOid = await code.branchTip(repo, branch);
      if (!expectedOid) return;
      const ref = "refs/heads/" + branch;
      const path = root(repo) + "/refs/deletions/";
      const expectedVersion = number((await api.get(root(repo) + "/")).version, 0);
      let job = await api.request("POST", path, { ref, expectedOid, expectedVersion }, 202);
      const id = name(job.id);
      for (let reads = 0; ; reads++) {
        const deletion = row(job.deletion);
        ensure(job.id === id && deletion.ref === ref && deletion.expectedOid === expectedOid);
        if (job.state === "succeeded") return;
        one(job.state, "admitted", "receiving");
        ensure(reads < 30, "branch deletion pending");
        if (reads) await Bun.sleep(1000);
        job = await api.get(path + part(id));
      }
    },
    mergedPulls: (repo, since) => merged(api, repo, since),
    mergedPullsOf: (repo, sha) => merged(api, repo, 0, oid(sha)),
  };
}
