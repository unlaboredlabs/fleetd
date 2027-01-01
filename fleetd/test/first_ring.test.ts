// The first ring's self-check on a throwaway workspace (.github/release/first-ring.ts, first-ring.yml): which builds a
// run checks and which they start from, read from rollout.json as edge lists it; and how a finished update run is judged.
// Before it, the check ran on fleetd's own self-hosted workspace alone, and once that was off nothing passed.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ASSET, AT_ONCE, failedIn, judge, plan } from "../../.github/release/first-ring.ts";
import { pickerIn } from "../src/hub/update/index.ts";
import type { UpdatePart, UpdateRun } from "../src/shared/contracts.ts";
import { pick, type Rollout, type RolloutBuild } from "../src/update/rollout.ts";
import { tempHome } from "./helpers.ts";
import { signerEnv, signFile, testKey } from "./release_signing.ts";

const sha = (n: number) => String(n % 10).repeat(64);
const b = (n: number, more: Partial<RolloutBuild> = {}): RolloutBuild => ({
  build: `0.9.${n}`,
  version: `0.9.${n}+20261203.abc${n}`,
  commit: String(n % 10).repeat(40),
  publishedAt: "2026-12-03T08:00:00Z",
  sha256: { [ASSET]: sha(n), "fleetd-bun-darwin-arm64": sha(n + 1) },
  ...more,
});
const passed = { hubPassedAt: "2026-12-03T07:44:25Z", passedAt: "2026-12-03T07:59:38Z" };

const NOW = Date.parse("2026-12-03T14:00:00Z");
const builds = (p: ReturnType<typeof plan>) => p.checks.map((c) => c.build);

test("every listed build of the last day that no check has passed or failed is checked, newest first, from the newest that passed", () => {
  // As on Dec 25: 151's Edge run was cut off once it was listed, and 152 came out and passed before anyone looked.
  const r: Rollout = {
    builds: [b(153), b(152, { hubPassedAt: "2026-12-03T13:21:12Z" }), b(151), b(150), b(149, { haltedAt: "2026-12-03T10:00:00Z" }), b(148, passed), b(147, passed), b(146, { publishedAt: "2026-12-02T13:59:00Z" })],
  };
  const p = plan(r, { failed: new Set(["0.9.150"]), now: NOW });
  expect(p.checks).toEqual(
    [153, 151].map((n) => ({ build: `0.9.${n}`, version: `0.9.${n}+20261203.abc${n}`, from: "0.9.148", from_asset: `${ASSET}-${"8".repeat(16)}`, from_sha256: "8".repeat(64) })),
  );
  expect(p.why).toContain("0.9.150 failed the first ring's self-check, and stays held");
  // By hand, one that failed is checked again; one that passed, was halted or isn't listed never is.
  const named = (build: string) => builds(plan(r, { named: build, failed: new Set(["0.9.150"]), now: NOW }));
  expect([named("0.9.150"), named("0.9.146"), named("0.9.148"), named("0.9.149"), named("0.9.1")]).toEqual([["0.9.150"], [], [], [], []]);
  // A dry run looks at the newest, whatever is known of it.
  expect(builds(plan({ builds: r.builds.slice(1) }, { dry: true, now: NOW }))).toEqual(["0.9.152"]);
  expect(builds(plan({ builds: [160, 159, 158, 157, 156, 155].map((n) => b(n)).concat(b(147, passed)) }, { now: NOW }))).toHaveLength(AT_ONCE);
});

const WORKFLOW = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/first-ring.yml"), "utf8")) as {
  concurrency: { group: string };
  jobs: Record<"plan" | "check", { if: string; steps: { name?: string; run?: string }[] }>;
};

test("a listed build is looked at at once, an Edge run that didn't succeed leads to a look too, and a check's failure is read back from its step's name, a dry run's not", () => {
  // publish.sh starts one as it lists a build (publish_hang.test.ts). An Edge run may end between the two, and then it
  // failed or was cut off; after one that succeeded a second look would check the same build again.
  expect(WORKFLOW.jobs.plan.if).toContain(`!contains(fromJSON('["success", "skipped"]'), github.event.workflow_run.conclusion)`);
  // Both kinds take turns, so neither checks what the other is checking.
  expect(WORKFLOW.concurrency.group).toContain("(github.event_name == 'workflow_run' && !contains(fromJSON('[\"success\", \"skipped\"]'), github.event.workflow_run.conclusion) || github.event_name == 'workflow_dispatch' && inputs.build == '' && inputs.dry_run != true) && 'first-ring'");
  const step = WORKFLOW.jobs.check.steps.find((s) => s.run?.includes("first-ring.ts check"))!.name!;
  const named = (dry: string) => step.replace("${{ matrix.build }}", "0.9.151").replace("${{ env.DRY == '1' && ' (dry run)' || '' }}", dry);
  expect([...failedIn(["Set up the workspace and its node on 0.9.148", named(""), "Pass 0.9.152", ""])]).toEqual(["0.9.151"]);
  expect([...failedIn([named(" (dry run)")])]).toEqual([]);
});

test("the plan asks for the last day's failed runs, and without GitHub's answer checks nothing", () => {
  const home = tempHome();
  try {
    const dir = home.dir;
    mkdirSync(join(dir, "bin"));
    const list = JSON.stringify({ builds: [b(152), b(151), b(150)].map((x) => ({ ...x, publishedAt: new Date().toISOString() })).concat(b(148, passed)) });
    writeFileSync(join(dir, "rollout.json"), list);
    // GitHub: run 7 failed on 0.9.151, and its answer to --jq is the names themselves.
    writeFileSync(
      join(dir, "bin/gh"),
      `#!/usr/bin/env bash
case "$*" in
  "release download edge"*) ;;
  *first-ring.yml/runs*status=failure*) [ -z "\${REFUSED:-}" ] || { echo "HTTP 502" >&2; exit 1; }; echo 7 ;;
  *actions/runs/7/jobs*) echo "Update them to 0.9.151 and check" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const root = join(import.meta.dir, "../..");
    const run = (name: string, more: Record<string, string>) => {
      const out = join(dir, name);
      writeFileSync(out, "");
      const env = { PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "unlaboredlabs/fleetd", BUILD: "", ...more };
      const ran = Bun.spawnSync(["bash", "-e", "-c", WORKFLOW.jobs.plan.steps.find((s) => s.name === "Plan")!.run!], { cwd: root, env });
      return { code: ran.exitCode, said: ran.stderr.toString(), out: readFileSync(out, "utf8") };
    };
    const ok = run("ok", {});
    expect([ok.code, ok.said]).toEqual([0, "0.9.151 failed the first ring's self-check, and stays held\n"]);
    expect((JSON.parse(ok.out.replace(/^checks=/, "")) as { build: string }[]).map((c) => c.build)).toEqual(["0.9.152", "0.9.150"]);
    expect(run("refused", { REFUSED: "1" })).toMatchObject({ code: 1, out: "" });
    // A publish that failed between the two lists, the signed one first: its build is looked at all the same. A signed
    // list that doesn't check is not read.
    const key = testKey();
    const { RELEASE_CERTS } = signerEnv(dir, key.key, [key.cert]);
    writeFileSync(join(dir, "rollout.json"), JSON.stringify({ builds: [b(148, passed)] }));
    writeFileSync(join(dir, "rollout.signed"), signFile("rollout", list, testKey().key));
    expect(run("forged", { RELEASE_CERTS })).toMatchObject({ code: 1, out: "" });
    writeFileSync(join(dir, "rollout.signed"), signFile("rollout", list, key.key));
    const signed = run("signed", { RELEASE_CERTS });
    expect([signed.code, (JSON.parse(signed.out.replace(/^checks=/, "")) as { build: string }[]).map((c) => c.build)]).toEqual([0, ["0.9.152", "0.9.150"]]);
  } finally {
    home.done();
  }
});

test("the first ring's workspace takes the build it is there to check, also once a newer one is out; every other one the newest that reaches it", () => {
  const home = tempHome();
  try {
    const r: Rollout = { builds: [b(152), b(151), b(148, passed)] };
    const from = "0.9.148+20261203.abc148";
    const to = (settings: object) => {
      writeFileSync(join(home.dir, "settings.json"), JSON.stringify(settings));
      const p = pick(r, pickerIn(home.dir), from, NOW);
      return p.kind === "move" ? p.build.build : p.kind;
    };
    expect(to({ ring: "first", build: "0.9.151" })).toBe("0.9.151");
    expect(to({ ring: "first" })).toBe("0.9.152");
    // Only the first ring's: nobody else reaches a build no check has passed.
    expect(to({ build: "0.9.151" })).toBe("stay");
    r.builds[1]!.haltedAt = "2026-12-03T13:00:00Z";
    expect(to({ ring: "first", build: "0.9.151" })).toBe("stay");
  } finally {
    home.done();
  }
});

test("a build that passed starts the cloud's pin bump, and a refused start leaves a warning, never a failure", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/rollout.yml"), "utf8")) as { jobs: Record<string, { needs?: string; if: string; steps: { run: string }[] }> };
  const job = jobs["cloud-pin"]!;
  expect(job.needs).toBe("flag");
  for (const part of ["github.ref == 'refs/heads/main'", "inputs.action == 'pass'", "inputs.dry_run != true"]) expect(job.if.split(" && ")).toContain(part);
  // Without always(), it runs only once the flag's own job wrote the pass.
  expect(job.if).not.toContain("always()");
  const home = tempHome();
  try {
    writeFileSync(join(home.dir, "gh"), `#!/bin/sh\necho "$*" >> "${home.dir}/calls"\nexit "$REFUSE"\n`, { mode: 0o755 });
    const run = (env: Record<string, string>) => {
      const ran = Bun.spawnSync(["bash", "-e", "-c", job.steps[0]!.run], { env: { PATH: `${home.dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, GITHUB_STEP_SUMMARY: "/dev/null", BUILD: "0.9.152", REFUSE: "0", ...env } });
      return [ran.exitCode, ran.stdout.toString().includes("::warning::")];
    };
    expect([run({ GH_TOKEN: "t" }), run({ GH_TOKEN: "t", REFUSE: "1" }), run({ GH_TOKEN: "" })]).toEqual([[0, false], [0, true], [0, true]]);
    expect(readFileSync(join(home.dir, "calls"), "utf8").split("\n")[0]).toBe("workflow run fleet-pin-bump.yml -R unlaboredlabs/fleetd-cloud --ref main");
  } finally {
    home.done();
  }
});

const part = (p: Partial<UpdatePart> & Pick<UpdatePart, "part" | "state">): UpdatePart => ({ name: p.part === "hub" ? "the hub" : "first-ring", from: "0.9.147+20261203.abc147", ...p });
const run = (parts: UpdatePart[], to = "0.9.156+20261203.abc156"): UpdateRun => ({
  id: "u1",
  channel: "edge",
  startedAt: "2026-12-03T14:00:00Z",
  finishedAt: "2026-12-03T14:04:00Z",
  to,
  parts,
});
const V = "0.9.156+20261203.abc156";

test("a failed self-check, a node that didn't take it, no node, or another build: it fails, saying why", () => {
  const node = part({ part: "node", machineId: "first-ring", state: "done" });
  expect(judge(run([part({ part: "hub", state: "rolled_back", stage: "health", message: "0.9.156 failed its self-check (first-ring didn't relink within 3 min), so 0.9.147 was put back" }), node]), V)).toEqual({
    pass: false,
    words: "the workspace didn't pass its self-check: the hub: rolled_back (0.9.156 failed its self-check (first-ring didn't relink within 3 min), so 0.9.147 was put back)",
  });
  expect(judge(run([part({ part: "hub", state: "done" }), part({ part: "node", machineId: "first-ring", state: "rolled_back", message: "didn't come up" })]), V)).toEqual({
    pass: false,
    words: "a node didn't take it: first-ring: rolled_back (didn't come up)",
  });
  expect(judge(run([part({ part: "hub", state: "done" })]), V)).toEqual({ pass: false, words: "no node took part, so nothing relinked" });
  expect(judge(run([part({ part: "hub", state: "done" }), node], "0.9.157+20261203.abc157"), V)).toEqual({
    pass: false,
    words: `the workspace went to 0.9.157+20261203.abc157, not ${V}`,
  });
  expect(judge(run([node]), V)).toEqual({ pass: false, words: "the run has no part for the workspace" });
});

