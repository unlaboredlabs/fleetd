// Edge publishes only green main commits: edge.yml starts at a push to main, beside CI, and sends its files, then waits for
// CI's run on that commit to pass (wait-ci.sh); a CI re-run that passes builds its own commit, never main's newest; and
// every CI job runs in full on main, so no job passes there without
// running (a scoped job's "nothing changed" would read as green and let a merge another PR broke ship). All but the iOS
// build, main's only, scoped there to what the push changed: half an hour on a Mac each merge would hold every edge
// build, and it compiles nothing else.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOWS = join(import.meta.dir, "../../.github/workflows");
const text = (name: string) => readFileSync(join(WORKFLOWS, name), "utf8");
const yaml = (name: string) => Bun.YAML.parse(text(name)) as Record<string, any>;

test("edge publishes a main commit only once CI passed on it, and builds that commit", () => {
  const edge = yaml("edge.yml");
  // A push builds beside CI and waits for it before anything goes out.
  expect(edge.on.push).toEqual({ branches: ["main"] });
  expect(edge.jobs.edge.with["wait-for-ci"]).toBe("${{ github.event_name == 'push' }}");
  const release = yaml("build-release.yml");
  // Its files go up beside CI, and publish.sh waits for CI before anyone can reach them (publish_hang.test.ts).
  const { files, publish } = release.jobs;
  expect(files.steps.at(-1)).toMatchObject({ run: ".github/release/publish.sh files", env: { WAIT_FOR_CI: "${{ inputs.wait-for-ci }}" } });
  expect(files.if).toContain("!contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled')");
  // Only what says it may go out does: one at a time, each that waits getting its turn (publish.sh lets an older build
  // give way).
  expect(publish.steps.at(-1).run).toBe(".github/release/publish.sh out");
  expect([publish.needs, publish.if]).toEqual([["plan", "files"], expect.stringContaining("needs.files.result == 'success' && needs.files.outputs.ready == 'true'")]);
  expect(files.concurrency).toBeUndefined();
  // In the group that whole Edge runs held before builds ran side by side: one of those, still going or run again, puts
  // its build out from its own commit's workflow, which knows no other lock.
  expect(publish.concurrency).toEqual({ group: "${{ inputs.channel == 'edge' && 'release-edge' || format('release-{0}-publish', inputs.channel) }}", "cancel-in-progress": false, queue: "max" });
  expect(publish.steps.at(-1).env.FORCE_APP).toBe("${{ inputs.force-app }}");
  // The renderer hot update isn't edge's: desktop-renderer.yml publishes it (below).
  expect(Object.keys(release.jobs).filter((j) => j.startsWith("desktop-renderer"))).toEqual([]);
  // A CI re-run that passes builds that run's commit, only while it is still main's newest (github.sha, for a
  // workflow_run): an older one's change ships with the newer commit's build. A first pass's commit is already building
  // from its push.
  expect(edge.on.workflow_run).toEqual({ workflows: [yaml("ci.yml").name], types: ["completed"], branches: ["main"] });
  const job = edge.jobs.edge;
  expect(job.if).toContain("github.event.workflow_run.conclusion == 'success'");
  expect(job.if).toContain("github.event.workflow_run.event == 'push'");
  expect(job.if).toContain("github.event.workflow_run.run_attempt > 1");
  expect(job.if).toContain("github.event.workflow_run.head_sha == github.sha");
  // Each commit builds in a group of its own, waiting for no other's. A CI completion that builds nothing never takes the
  // waiting place there from a run that does: its own group, by the same test as the job's.
  const group = String(edge.concurrency.group).replace(/\s+/g, " ");
  expect(group).toContain(
    "github.event_name == 'workflow_run' && !(github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && github.event.workflow_run.run_attempt > 1 && github.event.workflow_run.head_sha == github.sha) && format('edge-noop-{0}', github.run_id)",
  );
  expect(group.indexOf("edge-noop-")).toBeLessThan(group.indexOf("format('release-edge-{0}', github.event.workflow_run.head_sha || github.sha)"));
  expect(job.with.sha).toBe("${{ github.event.workflow_run.head_sha || '' }}");
  // Every job of the build checks out, and publishes, that commit.
  const build = text("build-release.yml");
  expect(yaml("build-release.yml").env.RELEASE_SHA).toBe("${{ inputs.sha || github.sha }}");
  const checkouts = build.split("\n").filter((l) => l.includes("uses: actions/checkout@")).length;
  expect(build.split("\n").filter((l) => l.includes("ref: ${{ env.RELEASE_SHA }}")).length).toBe(checkouts);
  expect(build).not.toContain("$GITHUB_SHA");
});

/** publish.sh run for build 0.9.12 of `two` (a CLI build in dist/), on a repo whose origin has build-0.9.12 at `tagged`
 * (none when undefined), against a stand-in gh that logs each call and holds no other release: its status, output and gh's
 * calls. `refuses` is the write GitHub refuses the token, a release's creation, a draft's publishing or the edge and nightly tags' move, and
 * `main` where main is by then: at `two`, or past it, with the same workflows or others. */
function publishAs(
  tagged: "one" | "two" | undefined,
  { refuses, main = "two", channel = "edge", ci }: { refuses?: "create" | "publish" | "push"; ci?: "success" | "failure"; main?: "two" | "past" | "past, workflows changed"; channel?: "edge" | "stable" } = {},
): { status: number; log: string; calls: string[] } {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/fleetd-edge-publish-${Math.random().toString(36).slice(2)}`;
  const env = { PATH: `${dir}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.invalid" };
  const run = (args: string[]) => Bun.spawnSync(args, { cwd: dir, env }).stdout.toString().trim();
  Bun.spawnSync(["mkdir", "-p", `${dir}/bin`, `${dir}/dist`]);
  run(["git", "init", "-q", "-b", "main"]);
  run(["git", "commit", "-q", "--allow-empty", "-m", "one"]);
  const one = run(["git", "rev-parse", "HEAD"]);
  run(["git", "commit", "-q", "--allow-empty", "-m", "two"]);
  const two = run(["git", "rev-parse", "HEAD"]);
  run(["git", "init", "-q", "--bare", `${dir}/origin.git`]);
  run(["git", "remote", "add", "origin", `${dir}/origin.git`]);
  if (tagged !== undefined) run(["git", "push", "-q", "origin", `${{ one, two }[tagged]}:refs/tags/build-0.9.12`]);
  Bun.write(join(dir, "dist/fleetd-bun-linux-x64"), "cli\n");
  // gh: every call logged; no release exists but a tagged build's, which is out, and the draft it made, so each other read fails as GitHub's does, and a release's asset list is empty.
  // bun (rollout.ts) logged beside it.
  writeFileSync(
    join(dir, "bin/gh"),
    `#!/bin/sh\necho "$*" >> "${dir}/gh.log"\n` +
      `case "$*" in *isDraft*) ${tagged === undefined ? "" : "echo false; exit; "}grep -q "^release create $3 --draft" "${dir}/gh.log" && echo true && exit; echo "release not found" >&2; exit 1;; *--json*) exit 0;; esac\n` +
      `case "$2" in\n` +
      `  */commits/main) echo ${main === "two" ? two : "main"}; exit;;\n` +
      `  */compare/${two}...main) echo ahead; exit;;\n  */compare/*) echo identical; exit;;\n` +
      `  repos/*/ci.yml/runs*) echo completed ${ci ?? ""} https://ci; exit;;\n` +
      `  */contents/.github?ref=main) echo ${main === "past" ? "same" : "others"}; exit;;\n  */contents/*) echo same; exit;;\n` +
      `  */releases/tags/*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;\n  download|view) echo "release not found" >&2; exit 1;;\n` +
      `  create) ${refuses === "create" ? "echo 'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/o/r/releases)' >&2; exit 1" : ""};;\n` +
      `esac\n` +
      (refuses === "publish" ? `case "$*" in *--draft=false*) echo 'HTTP 403: Resource not accessible by integration' >&2; exit 1;; esac\n` : ""),
  );
  if (refuses === "push") {
    const words = "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission";
    writeFileSync(join(dir, "origin.git/hooks/pre-receive"), `#!/bin/sh\necho '${words}' >&2\nexit 1\n`, { mode: 0o755 });
  }
  writeFileSync(join(dir, "bin/bun"), `#!/bin/sh\necho "bun $(basename "$1") $2" >> "${dir}/gh.log"\n`);
  Bun.spawnSync(["chmod", "+x", join(dir, "bin/gh"), join(dir, "bin/bun")]);
  const ran = Bun.spawnSync(["bash", join(import.meta.dir, "../../.github/release/publish.sh")], {
    cwd: dir,
    env: { ...env, CHANNEL: channel, VERSION: channel === "edge" ? "0.9.12+20261127.6c77787" : "1.2.3", BUILD: channel === "edge" ? "0.9.12" : "", APP_BUILT: "false", CLI_PUBLISH: "true", RELEASE_SHA: two, GH_TOKEN: "x", GITHUB_REPOSITORY: "o/r", WAIT_FOR_CI: String(ci !== undefined) },
  });
  const calls = Bun.file(join(dir, "gh.log")).size > 0 ? readFileSync(join(dir, "gh.log"), "utf8").trim().split("\n") : [];
  Bun.spawnSync(["rm", "-rf", dir]);
  return { status: ran.exitCode, log: `${ran.stdout.toString()}${ran.stderr.toString()}`, calls };
}

test("a publish never puts a build into another commit's build-<number> release", () => {
  // As on Nov 27: build-0.9.12 is Nov 25's build, and a build that got its number again stops before any upload.
  const reused = publishAs("one");
  expect(reused.status).not.toBe(0);
  expect(reused.log).toContain("build-0.9.12 is already");
  expect(reused.calls.filter((c) => /^release (create|upload|edit)/.test(c))).toEqual([]);
  // Its own number, new or (a re-run of the publish) already its own, goes up as before.
  for (const tagged of [undefined, "two"] as const) {
    const own = publishAs(tagged);
    expect(own.log).not.toContain("is already");
    expect(own.calls).toContainEqual(expect.stringMatching(/^release upload build-0\.9\.12 /));
  }
});

test("a build GitHub refuses a release, as main has changed a workflow since, leaves it to the newer commit's build", () => {
  const writes = (calls: string[]) => calls.filter((c) => /^(release (upload|edit)|workflow|bun )/.test(c));
  // Nothing is up yet, and the newer commit's build comes: green, saying why, with nothing listed.
  const overtaken = publishAs(undefined, { refuses: "create", main: "past, workflows changed" });
  expect([overtaken.status, overtaken.log]).toEqual([0, expect.stringContaining("the newer commit's build goes out instead")]);
  expect(writes(overtaken.calls)).toEqual([]);
  // The same refusal at main's newest commit, or with the same workflows as it, is a missing permission: red.
  for (const main of ["two", "past"] as const) {
    const refused = publishAs(undefined, { refuses: "create", main });
    expect([refused.status, refused.log]).toEqual([1, expect.stringContaining("Resource not accessible by integration")]);
    expect(writes(refused.calls)).toEqual([]);
  }
  // A stable release is one a person started, and no other run brings it: red, saying what to do.
  const stable = publishAs(undefined, { channel: "stable", refuses: "create", main: "past, workflows changed" });
  expect([stable.status, stable.log]).toEqual([1, expect.stringContaining("start Release again, on main's newest commit")]);
  expect(writes(stable.calls)).toEqual([]);
});

test("a build already listed goes up on edge though GitHub refuses to move the edge tag, as main has changed a workflow since", () => {
  const overtaken = publishAs(undefined, { refuses: "push", main: "past, workflows changed" });
  expect([overtaken.status, overtaken.log]).toEqual([0, expect.stringContaining("::warning::GitHub refused to move the edge tag")]);
  expect(overtaken.calls).toContainEqual(expect.stringMatching(/^release upload edge .*release\.json/));
  // Refused at main's newest commit: red.
  const refused = publishAs(undefined, { refuses: "push" });
  expect([refused.status, refused.calls.filter((c) => c.startsWith("release upload edge "))]).toEqual([1, []]);
});

test("a build GitHub refuses once its files are up, or that CI fails, leaves no draft; a stable release waits for CI before it puts anything up", () => {
  const publishing = publishAs(undefined, { refuses: "publish", main: "past, workflows changed" });
  expect([publishing.status, publishing.log]).toEqual([0, expect.stringContaining("the newer commit's build goes out instead")]);
  expect(publishing.calls.at(-1)).not.toMatch(/^(bun|workflow)/);
  expect(publishing.calls).toContain("release delete build-0.9.12 --yes");
  const refused = publishAs(undefined, { refuses: "publish" });
  expect([refused.status, refused.calls.filter((c) => /^(bun|workflow|release upload edge)/.test(c))]).toEqual([1, []]);
  const stable = publishAs(undefined, { channel: "stable", ci: "failure" });
  expect([stable.status, stable.calls.filter((c) => /^(release (create|upload|edit)|workflow)/.test(c))]).toEqual([1, []]);
  expect(publishAs(undefined, { channel: "stable", ci: "success" }).calls).toContainEqual(expect.stringMatching(/^release create v1\.2\.3 /));
});

test("the cloud's pin move starts for a build that is really made, beside it, and a refused start fails nothing", () => {
  const job = yaml("build-release.yml").jobs["cloud-pin"];
  expect(job.needs).toBe("plan");
  for (const part of ["github.ref == 'refs/heads/main'", "inputs.channel == 'edge'", "inputs.publish", "needs.plan.outputs.skip != 'true'"]) expect(job.if.split(/\s*&&\s*/)).toContain(part);
  // Without always(), it runs only once the plan has decided; and nothing of the build waits for it.
  expect(job.if).not.toContain("always()");
  expect(Object.values(yaml("build-release.yml").jobs).filter((j: any) => [j.needs].flat().includes("cloud-pin"))).toEqual([]);
  const dir = `${process.env.TMPDIR ?? "/tmp"}/fleetd-cloud-pin-${Math.random().toString(36).slice(2)}`;
  Bun.spawnSync(["mkdir", "-p", dir]);
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${dir}/calls"\nexit "$REFUSE"\n`, { mode: 0o755 });
  const run = (env: Record<string, string>) => {
    const ran = Bun.spawnSync(["bash", "-e", "-c", job.steps[0].run], { env: { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, GITHUB_STEP_SUMMARY: "/dev/null", BUILD: "0.9.12", REFUSE: "0", ...env } });
    return [ran.exitCode, ran.stdout.toString().includes("::warning::")];
  };
  expect([run({ GH_TOKEN: "t" }), run({ GH_TOKEN: "t", REFUSE: "1" }), run({ GH_TOKEN: "" })]).toEqual([[0, false], [0, true], [0, true]]);
  expect(readFileSync(join(dir, "calls"), "utf8").split("\n")[0]).toBe("workflow run fleet-pin-bump.yml -R unlaboredlabs/fleetd-cloud --ref main");
  Bun.spawnSync(["rm", "-rf", dir]);
});
