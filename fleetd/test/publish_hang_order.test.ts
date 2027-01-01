// Two edge builds side by side, published for real as publish_hang.test.ts does it, their steps in every order that decides
// which is out at the end.
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feedBuild } from "../../.github/release/rollout.ts";
import { pulled } from "../../app/desktop/src/main/update-stage.ts";
import { parseRollout } from "../src/update/rollout.ts";
import { afterSigned, consistent, drafts, inOrder, offers, setup, signed, type Published } from "./publish_hang_kit.ts";

setup();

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

test.concurrent("the app of a build whose publish stopped before edge held it is carried on whole, under the version it is listed with", async () => {
  // The second build's publish stops there as well, and the third still finds the app where the first put it.
  for (const [name, second] of [["stopped", ""], ["stopped-twice", " before release upload edge */next-*-fleetd-linux-x64 "]] as const) {
    const runs = await inOrder(name, ["0.9.12 files", "0.9.13 files", "0.9.12 out before release upload edge */next-*-fleetd-linux-x64 ", `0.9.13 out${second}`, ...(second === "" ? [] : ["0.9.13 out"])], undefined, { sameApp: true });
    const [stopped, last] = [runs[2]!, runs.at(-1)!];
    expect([name, stopped.status, consistent(stopped).release.build, carried(stopped).now]).toEqual([name, 1, "0.9.11", "0.9.12"]);
    expect([name, last.status, last.log]).toEqual([name, 0, expect.stringContaining("is out already, as 0.9.12+")]);
    expect(carried(last)).toEqual({ apps: [["0.9.13", "0.9.12"], ["0.9.12", "0.9.12"], ["0.9.11", "0.9.11"]], now: "0.9.12", pulled: ["0.9.11", "0.9.11"] });
    // Edge has the app's files now, each as the signed release says (`consistent`), and its plain copies and checksums.
    expect(consistent(last).release).toMatchObject({ build: "0.9.13", appVersion: expect.stringContaining("0.9.12+") });
    const plain = { "fleetd-desktop-macos-universal.zip": "the Mac app of 0.9.12, zipped\n", "fleetd-desktop-macos-universal.dmg": "the Mac app of 0.9.12\n", "fleetd-desktop-linux-x86_64.AppImage": "the app of 0.9.12\n", "fleetd-app-linux-x64.tar.gz": "the old CLIs' app of 0.9.12\n", "fleetd-desktop-linux-amd64.deb": "the Debian app of 0.9.12\n", "fleetd-desktop-shell.json": "the shell of 0.9.12\n", "fleetd-bun-linux-x64": "the CLI of 0.9.13\n" };
    expect((JSON.parse(last.releases.edge!["changes.json"]!) as { changes: { subject: string }[] }).changes.map((c) => c.subject)).toEqual(["Build 0.9.13", "Build 0.9.12", "Build 0.9.11"]);
    for (const tag of ["edge", "nightly"]) {
      for (const [file, holds] of Object.entries(plain)) expect([tag, file, last.releases[tag]![file]]).toEqual([tag, file, holds]);
      for (const [file, holds] of Object.entries(plain)) expect(last.releases[tag]!.SHA256SUMS).toContain(`${new Bun.CryptoHasher("sha256").update(holds).digest("hex")}  ${file}\n`);
    }
  }
});

test.concurrent("a build that carries an earlier app on has none of its own on its release, so an installed app is one that a pull takes back", async () => {
  const [, both, , last] = await inOrder("own-app-gone", sideBySide, undefined, { sameApp: true });
  const app = (p: Published) => Object.keys(p.releases["build-0.9.13"]!).filter((f) => /fleetd-(desktop|app)-|latest-/.test(f));
  expect(app(both!)).not.toEqual([]);
  expect([last!.status, drafts(last!), app(last!)]).toEqual([0, [], []]);
  expect(last!.releases["build-0.9.12"]).toHaveProperty(["fleetd-desktop-macos-universal.dmg"]);
  const list = parseRollout(signed(last!, "rollout"));
  for (const named of ["0.9.12", "0.9.13"]) {
    const after = { builds: list.builds.map((b) => (b.build === named ? { ...b, appPulledAt: "2026-12-25T00:00:00Z" } : b)) };
    expect([named, pulled(after, list.builds.find((b) => b.build === "0.9.12")!.version)]).toEqual([named, true]);
  }
  // The files that can't be taken away keep the build from going out.
  const kept = await inOrder("own-app-kept", [...sideBySide.slice(0, 3), "0.9.13 out 502 release delete-asset build-0.9.13 "], undefined, { sameApp: true });
  expect([kept[3]!.status, drafts(kept[3]!)]).toEqual([1, ["build-0.9.13"]]);
  offers(kept[3]!, "0.9.12");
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
