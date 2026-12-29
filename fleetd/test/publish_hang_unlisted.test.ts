// An edge build published beside its CI, for real as publish_hang.test.ts does it: its files are up before CI passed, on
// a draft that nothing which updates can reach, and only a build that passed is listed.
import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout, pick } from "../src/update/rollout.ts";
import { setup, consistent, publish, type Published } from "./publish_hang_kit.ts";

setup();

/** The releases still drafts: GitHub has no tag for one, and answers 404 for its files to who can't write to the repo. */
const drafts = (p: Published) => readdirSync(join(p.dir, "drafts"));

test.concurrent("a build's files are up before CI is green, where nothing that updates can reach them; then it is listed and its self-check starts", async () => {
  const p = await publish("beside-ci", [], { WAIT_FOR_CI: "true", CI: "success" });
  expect([p.status, consistent(p).builds, drafts(p)]).toEqual([0, ["0.9.12", "0.9.11"], []]);
  // While CI ran: the build's release was a draft, edge's files and its list were the build before's.
  const waiting = readFileSync(join(p.dir, "waiting"), "utf8");
  expect(waiting).toContain("build-0.9.12\n");
  const list = parseRollout(waiting.slice(waiting.indexOf("{")));
  expect(list.builds.map((b) => b.build)).toEqual(["0.9.11"]);
  for (const ring of ["first", "everyone"] as const) expect(pick(list, { ring, bucket: 0, speed: "fast" }, list.builds[0]!.version, Date.now()).kind).toBe("stay");
  const at = (call: RegExp) => p.calls.findIndex((c) => call.test(c));
  const order = [
    at(/^ask release create build-0\.9\.12 --draft /),
    at(/^done release upload build-0\.9\.12 .*fleetd-bun-linux-x64-/),
    at(/^ask api repos\/unlaboredlabs\/fleetd\/actions\/workflows\/ci\.yml\/runs/),
    at(/^done release edit build-0\.9\.12 --draft=false/),
    at(/^done release upload edge .*rollout\.signed/),
    at(/^done workflow run first-ring\.yml -R unlaboredlabs\/fleetd$/),
    at(/^ask release upload edge .*fleetd-linux-x64 /),
  ];
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  // Nothing but the draft is written before CI's answer, and no file of the build goes up after it.
  const writes = (calls: string[]) => calls.filter((c) => /^ask (release (create|edit|upload|delete)|api -X|workflow)/.test(c));
  expect(writes(p.calls.slice(0, order[2])).filter((c) => !/^ask release (create|upload) build-0\.9\.12 /.test(c))).toEqual([]);
  expect(p.calls.slice(order[2]).filter((c) => /release upload build-0\.9\.12 /.test(c))).toEqual([]);
});

test.concurrent("a commit whose CI fails publishes nothing, and leaves nothing of its build behind", async () => {
  const p = await publish("red-ci", [], { WAIT_FOR_CI: "true", CI: "failure" });
  expect([p.status, p.log]).toEqual([1, expect.stringContaining("CI ended failure")]);
  expect(consistent(p)).toMatchObject({ release: { build: "0.9.11" }, builds: ["0.9.11"] });
  expect([Object.keys(p.releases).sort(), drafts(p)]).toEqual([["build-0.9.11", "edge", "nightly"], []]);
  expect(p.calls.filter((c) => c.includes("first-ring.yml") || c.includes("--draft=false"))).toEqual([]);
});

test.concurrent("a draft that a run cut off left under this number is never taken for this build's", async () => {
  const p = await publish("left", [], {}, (dir) => {
    mkdirSync(join(dir, "releases/build-0.9.12"));
    writeFileSync(join(dir, "releases/build-0.9.12/fleetd-bun-linux-x64-0000000000000000"), "another commit's\n");
    writeFileSync(join(dir, "drafts/build-0.9.12"), "");
  });
  expect([p.status, consistent(p).builds, drafts(p)]).toEqual([0, ["0.9.12", "0.9.11"], []]);
  expect(p.releases["build-0.9.12"]).not.toHaveProperty("fleetd-bun-linux-x64-0000000000000000");
});

/** 0.9.12 is out already, as its first publish left it: this one is that publish run again. */
const out = (dir: string) => {
  mkdirSync(join(dir, "releases/build-0.9.12"));
  writeFileSync(join(dir, "releases/build-0.9.12/fleetd-bun-linux-x64-0000000000000000"), "being downloaded\n");
};
const OUT = { "fleetd-bun-linux-x64-0000000000000000": "being downloaded\n" };

test.concurrent("a publish run again never deletes the build that is out, also when GitHub doesn't say that it is", async () => {
  const p = await publish("out-unread", ["before 99 release view build-0.9.12 --json isDraft"], { SIM_HANG: "1" }, out);
  expect([p.status, p.log]).toEqual([1, expect.stringContaining("couldn't read whether build-0.9.12 is there already")]);
  expect(p.releases["build-0.9.12"]).toEqual(OUT);
  expect(p.calls.filter((c) => /^ask release (create|delete|edit|upload) /.test(c))).toEqual([]);
  // One that GitHub won't let it make, and that turns out to be out, stays too: only a draft goes.
  const refused = await publish("out-refused", [], { OUT_BY_CREATE: "1" });
  expect(refused.status).toBe(1);
  expect(refused.releases["build-0.9.12"]).toEqual(OUT);
  expect(refused.calls.filter((c) => c.startsWith("ask release delete build-0.9.12"))).toEqual([]);
});

test.concurrent("a publish run again leaves the build that is out alone when GitHub first says there is none, or answers twice", async () => {
  const red = { WAIT_FOR_CI: "true", CI: "failure" };
  // GitHub's first answer about 0.9.12 is "release not found", though it is out.
  const missed = (dir: string) => {
    out(dir);
    const gh = readFileSync(join(dir, "bin/gh"), "utf8");
    const miss = `if [[ "$call" == "release view build-0.9.12 --json isDraft"* && ! -e "$root/missed" ]]; then : > "$root/missed"; echo "release not found" >&2; exit 1; fi\n`;
    writeFileSync(join(dir, "bin/gh"), gh.replace('case "$cmd" in', () => `${miss}case "$cmd" in`));
  };
  const tagged = (dir: string) => {
    missed(dir);
    writeFileSync(join(dir, ".git/hooks/post-commit"), "#!/bin/sh\ngit push -q origin HEAD:refs/tags/build-0.9.12\n", { mode: 0o755 });
  };
  const [cut, tag, twice] = await Promise.all([
    // Its create is cut off then, and net.sh finds a release of that name: the one that is out.
    publish("missed", ["before 1 release create build-0.9.12"], { ...red, SIM_HANG: "1" }, missed),
    publish("missed-tagged", [], red, tagged),
    publish("answered-twice", ["after 1 release view build-0.9.12 --json isDraft"], red, out),
  ]);
  expect(cut.log).toContain("GitHub doesn't show build-0.9.12 as this run's draft");
  expect(tag.log).toContain("build-0.9.12 has its tag, but GitHub doesn't show its release as out");
  expect(twice.log).toContain("couldn't read whether build-0.9.12 is there already");
  for (const p of [cut, tag, twice]) {
    expect([p.status, p.releases["build-0.9.12"], consistent(p).builds]).toEqual([1, OUT, ["0.9.11"]]);
    expect(p.calls.filter((c) => /^ask (release (delete|edit|upload)|api -X|workflow) /.test(c))).toEqual([]);
  }
  expect([tag, twice].flatMap((p) => p.calls.filter((c) => c.startsWith("ask release create")))).toEqual([]);
});

test.concurrent("a publish run again puts nothing on the build that is out before CI passed", async () => {
  const [red, passed] = await Promise.all([publish("out-red", [], { WAIT_FOR_CI: "true", CI: "failure" }, out), publish("out-green", [], { WAIT_FOR_CI: "true", CI: "success" }, out)]);
  expect([red.status, red.releases["build-0.9.12"]]).toEqual([1, OUT]);
  expect(red.calls.filter((c) => /^ask (release (create|delete|edit|upload)|api -X) /.test(c))).toEqual([]);
  expect([passed.status, consistent(passed).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  expect(passed.releases["build-0.9.12"]).toMatchObject(OUT);
  const at = (call: RegExp) => passed.calls.findIndex((c) => call.test(c));
  expect(at(/ci\.yml\/runs/)).toBeLessThan(at(/^ask release upload build-0\.9\.12 /));
});

test.concurrent("a self-check GitHub refuses to start ends the run red, with the build out: the run's end starts it", async () => {
  const p = await publish("unchecked", [], { NO_DISPATCH: "1" });
  expect([p.status, p.log]).toEqual([1, expect.stringContaining("refused to start its self-check")]);
  expect(consistent(p)).toMatchObject({ release: { build: "0.9.12" }, builds: ["0.9.12", "0.9.11"] });
});
