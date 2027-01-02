import { test } from "bun:test";
import assert from "node:assert/strict";
import { Model } from "./property/train_model.ts";
import { git, REPO } from "./train_kit.ts";
import { checkResult, landingCases, landingRestarts, pullRequestRules, type Landing, type Setup } from "./train_cases.ts";

async function pullRequests({ crash, noCi }: Setup): Promise<Landing> {
  const m = new Model({ mode: "test_first", upToDate: true, prs: [] }, []);
  const { k } = m;
  const read = (...args: string[]) => git(k.origin, args);
  m.result = (sha) => checkResult(read("ls-tree", "--name-only", sha).split("\n"));
  if (noCi) {
    k.gh.required = [];
    k.gh.noCi = true;
    k.gh.runs = () => [];
  }
  const points: string[] = [];
  const reads = new Set<string>();
  m.interrupt = (args, write) => {
    const endpoint = args.find((arg) => arg.startsWith("repos/"))?.split("?")[0] ?? args.slice(0, 3).join(" ");
    if (!write) {
      // The first read at submission, review and CI. Later polls see the same server state.
      if (!/\/(pulls\/\d+|compare\/.*|check-runs)$/.test(endpoint) || reads.has(endpoint)) return;
      reads.add(endpoint);
    }
    const where = `${points.length / 2 + 1} ${endpoint}`;
    points.push("before " + where, "after " + where);
    if (crash === "before " + where) return "before";
    if (crash === "after " + where) return "after";
  };
  let n = 0;
  const landing: Landing = {
    points,
    async submit(files) {
      n++;
      k.pr(n, "branch-" + n, files);
      if (!noCi) m.started(k.gh.headOf("branch-" + n)!);
      await m.enqueue(n);
    },
    async redo(i, files) {
      k.pr(i + 1, "branch-" + (i + 1), files);
    },
    async release() {
      m.apply({ k: "release", pr: 1 });
    },
    async run(during) {
      let acted = false;
      if (during) m.duringCi = () => {
        if (acted || k.change(1).state !== "ci") return;
        acted = true;
        if (during === "push main") {
          k.commitMain({ outside: "other\n" });
          this.outside = read("rev-parse", "main");
        } else if (during === "hold") m.apply({ k: "hold", pr: 1 });
        else k.gh.pulls.get(1)!.state = "closed";
      };
      await m.run();
      delete m.duringCi;
      if (during) assert.ok(acted, m.trace.join("\n"));
      if (crash && m.restarts === 1) this.crashed = crash;
      assert.deepEqual(m.violations, []);
      return m.train.records.list({ repo: REPO, limit: 20 }).sort((a, b) => a.prNumber - b.prNumber);
    },
    git: async (...args) => read(...args),
    told: () => [...k.host.sends, ...k.host.held].map(([, text]) => text),
    async stop() { m.done(); },
  };
  return landing;
}

landingCases(test, pullRequests, pullRequestRules);
landingRestarts(test, pullRequests, pullRequestRules);
// Register the hub's direct adapter here once its train supports changes without a pull request.
