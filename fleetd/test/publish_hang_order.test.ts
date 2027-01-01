// Two edge builds side by side, published for real as publish_hang.test.ts does it, their steps in every order that decides
// which is out at the end.
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feedBuild } from "../../.github/release/rollout.ts";
import { parseRollout, pick } from "../src/update/rollout.ts";
import { setup, consistent, drafts, releasesAt, signed, type Published, type Step } from "./publish_hang_kit.ts";

setup();

// Two builds side by side (edge.yml): each sends its files (`files`) when they are ready, and goes out (`out`) one at a
// time, in whatever order they come. A step is `<build> <files|out>`, or `… red`: its commit's CI failed. `… <kind> <call>`
// has calls to GitHub fail in that step (the kit's `hangs`). 0.9.13 changes the app as 0.9.12 does, or not (`sameApp`).
async function inOrder(name: string, steps: string[], first?: (dir: string) => void, { sameApp = false, more = {} }: { sameApp?: boolean; more?: Record<string, string> } = {}) {
  const { dir, commit, one, now } = releasesAt(name, true);
  const before = await one("0.9.11", true);
  if (before.exitCode !== 0) throw new Error(`0.9.11 wasn't published: ${before.log}`);
  commit("0.9.12");
  commit("0.9.13", !sameApp);
  writeFileSync(join(dir, "log"), "");
  first?.(dir);
  const after: Published[] = [];
  for (const line of steps) {
    const [build, step, red, ...call] = line.split(" ") as [string, Step, string | undefined, ...string[]];
    if (call.length > 0) writeFileSync(join(dir, "hangs"), call.join(" ").split(" + ").map((c) => `${red} 99 ${c}\n`).join(""));
    after.push(now(await one(build, true, { WAIT_FOR_CI: "true", CI: red === "red" ? "failure" : "success", SIM_HANG: "1", ...more }, step)));
    if (call.length > 0) writeFileSync(join(dir, "hangs"), "");
  }
  return after;
}
/** Everything an install can read says one build: edge's and nightly's own files and lists, the desktop app's feeds for
 * every stage, and what a hub of the first ring is offered. */
function offers(p: Published, build: string) {
  const edge = p.releases.edge!;
  const feeds = Object.keys(edge).filter((f) => /^(latest|stage\d+)-(mac|linux)\.yml$/.test(f)).sort();
  expect(feeds).toEqual(["latest-linux.yml", "latest-mac.yml", "stage10-linux.yml", "stage10-mac.yml", "stage50-linux.yml", "stage50-mac.yml"]);
  for (const feed of feeds) expect([feed, edge[feed]!.split("\n")[0], edge[feed]]).toEqual([feed, `version: ${build}`, expect.stringContaining(`build-${build}/`)]);
  for (const to of ["edge", "nightly"]) {
    for (const feed of ["latest-linux.yml", "latest-mac.yml"]) expect([to, p.releases[to]![feed]]).toEqual([to, edge[feed]]);
    expect([to, p.releases[to]!["fleetd-bun-linux-x64"], p.releases[to]!["fleetd-desktop-macos-universal.dmg"]]).toEqual([to, `the CLI of ${build}\n`, `the Mac app of ${build}\n`]);
    expect((JSON.parse(p.releases[to]!["release.json"]!) as { build: string }).build).toBe(build);
  }
  const { release, builds } = consistent(p);
  expect([release.build, builds[0]]).toEqual([build, build]);
  const list = parseRollout(signed(p, "rollout"));
  const on = (version: string) => pick(list, { ring: "first", bucket: 0, speed: "fast" }, `${version}+20261225.abcdef0`, Date.now());
  expect(on(build).kind).toBe("stay");
  if (build !== "0.9.11") expect(on("0.9.11")).toMatchObject({ kind: "move", back: false, build: { build } });
}

test.concurrent("two builds at once, the newer one ready first: the older one gives way and changes nothing", async () => {
  const [, both, out, older] = await inOrder("newer-first", ["0.9.12 files", "0.9.13 files", "0.9.13 out", "0.9.12 out"]);
  // Both are up, side by side, and neither is anywhere an install reads.
  expect([both!.status, drafts(both!), consistent(older!).builds]).toEqual([0, [], ["0.9.13", "0.9.11"]]);
  offers(both!, "0.9.11");
  expect(out!.status).toBe(0);
  offers(out!, "0.9.13");
  // The older one ends green, saying why, and its files are gone; every other byte is as the newer build left it.
  expect([older!.status, older!.log]).toEqual([0, expect.stringContaining("build 0.9.13, of a later commit, is out already")]);
  const { "build-0.9.12": gone, ...rest } = out!.releases;
  expect([gone === undefined, older!.releases]).toEqual([false, rest]);
  const since = older!.calls.slice(out!.calls.length);
  expect(since.filter((c) => /^ask (release (create|edit|upload|delete|delete-asset)|api -X|workflow)/.test(c))).toEqual(["ask release delete build-0.9.12 --yes"]);
});

test.concurrent("two builds at once, the older one ready first: both go out, in order", async () => {
  const [, , older, newer] = await inOrder("older-first", ["0.9.13 files", "0.9.12 files", "0.9.12 out", "0.9.13 out"]);
  expect([older!.status, newer!.status]).toEqual([0, 0]);
  offers(older!, "0.9.12");
  offers(newer!, "0.9.13");
  expect(consistent(newer!).builds).toEqual(["0.9.13", "0.9.12", "0.9.11"]);
});

test.concurrent("a build whose CI fails, or that is cancelled after its files went up, holds up no other", async () => {
  // Red: nothing of it is left, and the next goes out as if it had never been.
  const [red, , after] = await inOrder("older-red", ["0.9.12 files red", "0.9.13 files", "0.9.13 out"]);
  expect([red!.status, Object.keys(red!.releases).sort()]).toEqual([1, ["build-0.9.11", "edge", "nightly"]]);
  expect(after!.status).toBe(0);
  offers(after!, "0.9.13");
  // The newer one red: the older one goes out.
  const [, newerRed, older] = await inOrder("newer-red", ["0.9.12 files", "0.9.13 files red", "0.9.12 out"]);
  expect([newerRed!.status, older!.status]).toEqual([1, 0]);
  offers(older!, "0.9.12");
  // Cancelled: its draft stays, and the first build that goes out 2 hours later takes it away. One of today's, of a
  // build that may still come, stays, and so does a newer one.
  const left = (tag: string, at: string) => (dir: string) => {
    mkdirSync(join(dir, "releases", tag));
    mkdirSync(join(dir, "drafts"), { recursive: true });
    writeFileSync(join(dir, "drafts", tag), at);
  };
  const [, swept] = await inOrder("cancelled", ["0.9.13 files", "0.9.13 out"], (dir) => {
    left("build-0.9.9", "2026-12-20T00:00:00Z")(dir);
    left("build-0.9.12", "")(dir);
    left("build-0.9.14", "2026-12-20T00:00:00Z")(dir);
  });
  expect(swept!.status).toBe(0);
  offers(swept!, "0.9.13");
  expect(Object.keys(swept!.releases).sort()).toEqual(["build-0.9.11", "build-0.9.12", "build-0.9.13", "build-0.9.14", "edge", "nightly"]);
});

test.concurrent("a build that goes out again changes nothing, also once a newer one is out", async () => {
  const [, , again, , , late] = await inOrder("again", ["0.9.12 files", "0.9.12 out", "0.9.12 out", "0.9.13 files", "0.9.13 out", "0.9.12 out"]);
  expect([again!.status, consistent(again!).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  offers(again!, "0.9.12");
  // It gives way now, and its own release, which people download from, stays.
  expect([late!.status, late!.log]).toEqual([0, expect.stringContaining("build 0.9.13, of a later commit, is out already")]);
  offers(late!, "0.9.13");
  expect(late!.releases["build-0.9.12"]).toEqual(again!.releases["build-0.9.12"]!);
});

test.concurrent("a build that was listed by a publish that then failed counts as out: the older one gives way", async () => {
  const [, , failed, older] = await inOrder("listed-only", ["0.9.12 files", "0.9.13 files", "0.9.13 out", "0.9.12 out"], (dir) => writeFileSync(join(dir, "hangs"), "before 99 release upload edge */next-*-fleetd-linux-x64 \n"));
  expect([failed!.status, consistent(failed!)]).toMatchObject([1, { release: { build: "0.9.11" }, builds: ["0.9.13", "0.9.11"] }]);
  expect([older!.status, consistent(older!).builds]).toEqual([0, ["0.9.13", "0.9.11"]]);
});

test.concurrent("a publish that can't read what is out stops before it changes anything, a repeated one too", async () => {
  const out = ["0.9.12 files", "0.9.13 files", "0.9.12 out", "0.9.13 out"];
  for (const [name, fails] of [
    ["unread", "502 release download * -p SHA256SUMS "],
    // gh's "release not found" counts only when GitHub says 404 to the tag itself.
    ["unsure", "lost release download * -p SHA256SUMS "],
    ["unread-tag", "lost release download edge  + api repos/*/releases/tags/edge"],
  ] as const) {
    const runs = await inOrder(name, [...out, `0.9.12 out ${fails}`]);
    const [was, late] = runs.slice(-2) as [Published, Published];
    offers(was, "0.9.13");
    expect([name, late.status, late.log]).toEqual([name, 1, expect.stringContaining("couldn't read what the build before this one holds, so nothing was published")]);
    expect(late.releases).toEqual(was.releases);
    expect(late.calls.slice(was.calls.length).filter((c) => /^ask (release (create|edit|upload|delete|delete-asset)|api -X|workflow)/.test(c))).toEqual([]);
  }
});

/** What edge lists, each build with the version of the app it carries, and the build whose app the feeds offer. */
const carried = (p: Published) => {
  const list = parseRollout(signed(p, "rollout"));
  const feed = (pulled?: string) => feedBuild({ ...list, builds: list.builds.map((b) => (b.build === pulled ? { ...b, appPulledAt: "2026-12-25T00:00:00Z" } : b)) }, 100, Date.now(), (b) => p.releases[`build-${b}`]!["latest-mac.yml"] !== undefined);
  return { apps: list.builds.map((b) => [b.build, b.appVersion?.split("+")[0]]), now: feed(), pulled: ["0.9.12", "0.9.13"].map(feed) };
};
const sideBySide = ["0.9.12 files", "0.9.13 files", "0.9.12 out", "0.9.13 out"];

test.concurrent("two builds at once that both built the app of one change put it out once, so pulling it from either takes it off the feeds", async () => {
  const [, , first, second] = await inOrder("one-app", sideBySide, undefined, { sameApp: true });
  expect([first!.status, second!.status]).toEqual([0, 0]);
  offers(first!, "0.9.12");
  expect(carried(second!)).toEqual({ apps: [["0.9.13", "0.9.12"], ["0.9.12", "0.9.12"], ["0.9.11", "0.9.11"]], now: "0.9.12", pulled: ["0.9.11", "0.9.11"] });
  // Everything of the app is 0.9.12's still, on edge and nightly, its checksums too; the CLI is 0.9.13's.
  const app = (p: Published, tag: string) => Object.entries(p.releases[tag]!).filter(([f]) => /^fleetd-desktop-|^(latest|stage\d+)-/.test(f));
  for (const tag of ["edge", "nightly"]) {
    expect([tag, app(second!, tag)]).toEqual([tag, app(first!, tag)]);
    expect(second!.releases[tag]!["fleetd-bun-linux-x64"]).toBe("the CLI of 0.9.13\n");
  }
  expect(consistent(second!).release).toMatchObject({ build: "0.9.13", appVersion: expect.stringContaining("0.9.12+") });
});

test.concurrent("the app goes out again when its build was started to make it anew, and nothing does while GitHub won't say whether it is out", async () => {
  const forced = await inOrder("forced", sideBySide, undefined, { sameApp: true, more: { FORCE_APP: "true" } });
  offers(forced.at(-1)!, "0.9.13");
  for (const call of ["api repos/*/commits", "api repos/*/compare/"]) {
    const [, , was, unsure] = await inOrder(`unsure-app-${call.length}`, [...sideBySide.slice(0, 3), `0.9.13 out 502 ${call}`], undefined, { sameApp: true });
    expect([unsure!.status, unsure!.log]).toEqual([1, expect.stringContaining("couldn't read whether edge has this commit's desktop app already")]);
    expect(unsure!.releases).toEqual(was!.releases);
  }
});

const afterSigned = "before 99 release upload edge */next-*-rollout.json";

test.concurrent("an older build gives way before leaving draft even when only the signed list has the newer build", async () => {
  const [, , failed, older] = await inOrder("signed-only", ["0.9.12 files", "0.9.13 files", "0.9.13 out", "0.9.12 out"], (dir) => writeFileSync(join(dir, "hangs"), `${afterSigned}\n`));
  expect([failed!.status, parseRollout(signed(failed!, "rollout")).builds[0]!.build, parseRollout(failed!.releases.edge!["rollout.json"]!).builds[0]!.build]).toEqual([1, "0.9.13", "0.9.11"]);
  expect([older!.status, older!.releases["build-0.9.12"]]).toEqual([0, undefined]);
  expect(older!.calls).not.toContain("ask release edit build-0.9.12 --draft=false");
});

test.concurrent("a missing or invalid rollout signature stops publication before the draft goes out", async () => {
  for (const bad of ["missing", "invalid"]) {
    const [, out] = await inOrder(bad, ["0.9.12 files", "0.9.12 out"], (dir) => {
      const file = join(dir, "releases/edge/rollout.signed");
      if (bad === "missing") rmSync(file);
      else writeFileSync(file, "invalid");
    });
    expect([bad, out!.status, drafts(out!)]).toEqual([bad, 1, ["build-0.9.12"]]);
  }
});

test.concurrent("a build whose files aren't there doesn't go out", async () => {
  const [p] = await inOrder("no-files", ["0.9.12 out"]);
  expect([p!.status, p!.log]).toEqual([1, expect.stringContaining("build-0.9.12 isn't there with this build's files")]);
  offers(p!, "0.9.11");
});

/** 0.9.11 is out, and then each step of 0.9.12 with its calls to GitHub that hang, and when its Mac files were signed. */
async function again(name: string, steps: [Step, string?, string?][]) {
  const { dir, one, now } = releasesAt(name, true);
  const before = await one("0.9.11", true);
  if (before.exitCode !== 0) throw new Error(`0.9.11 wasn't published: ${before.log}`);
  const after: Published[] = [];
  for (const [step, hang, at] of steps) {
    writeFileSync(join(dir, "hangs"), hang === undefined ? "" : `${hang}\n`);
    after.push(now(await one("0.9.12", true, { SIM_HANG: "1", ...(at === undefined ? {} : { SIGNED_AT: at }) }, step)));
  }
  return after;
}

test.concurrent("a build made again after its publish failed between its release and the list goes out", async () => {
  const [, failed, , out] = await again("unlisted", [["files"], ["out", "before 99 release upload edge */next-*-rollout.signed"], ["files"], ["out"]]);
  expect([failed!.status, consistent(failed!).builds, drafts(failed!)]).toEqual([1, ["0.9.11"], []]);
  expect(out!.status).toBe(0);
  offers(out!, "0.9.12");
});

test.concurrent("a build whose draft another run of its commit made anew and left empty goes out with all its files", async () => {
  const [files, cut, out] = await again("anew", [["files"], ["files", "before 99 release upload build-0.9.12 "], ["out"]]);
  expect([files!.status, cut!.status, Object.keys(cut!.releases["build-0.9.12"]!)]).toEqual([0, 1, []]);
  expect(out!.status).toBe(0);
  offers(out!, "0.9.12");
  expect(out!.releases["build-0.9.12"]).toEqual(files!.releases["build-0.9.12"]!);
  // They were there before anyone could reach the release.
  const at = (call: RegExp) => out!.calls.findLastIndex((c) => call.test(c));
  expect(at(/^done release upload build-0\.9\.12 /)).toBeLessThan(at(/^ask release edit build-0\.9\.12 --draft=false/));
});

test.concurrent("a build whose release another run of its commit put out, unlisted, is listed only with its own files there", async () => {
  const [, , failed, first, second] = await again("two-runs", [
    ["files", undefined, " at 1"],
    ["files", undefined, " at 2"],
    ["out", "before 99 release upload edge */next-*-rollout.signed", " at 2"],
    ["out", undefined, " at 1"],
    ["out", undefined, " at 2"],
  ]);
  expect([failed!.status, consistent(failed!).builds, drafts(failed!)]).toEqual([1, ["0.9.11"], []]);
  // `consistent` finds each listed file on the build's release, and `offers` the packages its feeds name.
  expect([first!.status, consistent(first!).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  offers(first!, "0.9.12");
  for (const p of [first!, second!]) for (const [, url] of p.releases.edge!["latest-mac.yml"]!.matchAll(/build-0\.9\.12\/(\S+)/g)) expect(p.releases["build-0.9.12"]).toHaveProperty([url!]);
  // Listed and on edge, the other run leaves every copy alone, including nightly.
  expect([second!.status, second!.log]).toEqual([1, expect.stringContaining("retry with the original artifacts")]);
  expect(second!.releases).toEqual(first!.releases);
});

test.concurrent("a retry after only the signed list went up refuses different Mac files and finishes with the original ones", async () => {
  const [, failed, files, changed, recovered] = await again("finish-signed", [
    ["files", undefined, " at 1"],
    ["out", afterSigned, " at 1"],
    ["files", undefined, " at 2"],
    ["out", undefined, " at 2"],
    ["out", undefined, " at 1"],
  ]);
  expect([failed!.status, parseRollout(signed(failed!, "rollout")).builds[0]!.build]).toEqual([1, "0.9.12"]);
  expect([files!.status, changed!.status, recovered!.status]).toEqual([0, 1, 0]);
  expect(files!.releases).toEqual(failed!.releases);
  expect(changed!.releases).toEqual(failed!.releases);
  offers(recovered!, "0.9.12");
  expect(recovered!.releases["build-0.9.12"]).toEqual(failed!.releases["build-0.9.12"]!);
  expect(consistent(recovered!).release.sha256).toMatchObject(parseRollout(signed(failed!, "rollout")).builds[0]!.sha256);
});

test.concurrent("a retry finishes edge when its release.signed went up but release.json stayed behind", async () => {
  const [, failed, recovered] = await again("finish-copy", [["files"], ["out", "before 99 api -X PATCH */releases/edge/* -f name=old-*-release.json "], ["out"]]);
  expect([failed!.status, JSON.parse(signed(failed!, "release")).build, JSON.parse(failed!.releases.edge!["release.json"]!).build]).toEqual([1, "0.9.12", "0.9.11"]);
  expect(recovered!.status).toBe(0);
  offers(recovered!, "0.9.12");
  expect(signed(recovered!, "rollout")).toBe(signed(failed!, "rollout"));
});

for (const [name, hang] of [
  ["edge", "before 99 api -X PATCH */releases/edge/* -f name=old-*-SHA256SUMS "],
  ["nightly", "before 99 release upload nightly */next-*-fleetd-bun-linux-x64 "],
] as const) {
  test.concurrent(`a retry repairs ${name} even when both edge release files are current`, async () => {
    const [, failed, retry] = await again(name, [["files"], ["out", hang], ["out"]]);
    expect([failed!.status, consistent(failed!).release.build, retry!.status]).toEqual([1, "0.9.12", 0]);
    offers(retry!, "0.9.12");
    for (const tag of ["edge", "nightly"]) {
      const files = retry!.releases[tag]!;
      const sum = new Bun.CryptoHasher("sha256").update(files["fleetd-bun-linux-x64"]!).digest("hex");
      expect(files.SHA256SUMS).toContain(`${sum}  fleetd-bun-linux-x64\n`);
    }
    expect(signed(retry!, "rollout")).toBe(signed(failed!, "rollout"));
  });
}

test.concurrent("a build whose files don't all go up stays a draft, unlisted", async () => {
  const [, , out] = await again("short", [["files"], ["files", "before 99 release upload build-0.9.12 "], ["out", "before 99 release upload build-0.9.12 "]]);
  expect([out!.status, drafts(out!)]).toEqual([1, ["build-0.9.12"]]);
  offers(out!, "0.9.11");
});
