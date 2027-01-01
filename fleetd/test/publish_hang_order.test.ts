// Two edge builds side by side, published for real as publish_hang.test.ts does it, their steps in every order that decides
// which is out at the end.
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { consistent, drafts, inOrder, offers, setup, signed } from "./publish_hang_kit.ts";

setup();

test.concurrent("two builds at once, the newer one ready first: the older one gives way and changes nothing", async () => {
  const [, both, out, older] = await inOrder("newer-first", ["0.9.12 files", "0.9.13 files", "0.9.13 out", "0.9.12 out"]);
  // Both are up, side by side, and neither is anywhere an install reads.
  expect([both!.status, drafts(both!), consistent(older!).builds]).toEqual([0, ["build-0.9.12", "build-0.9.13"], ["0.9.13", "0.9.11"]]);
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
  const [, , failed, older] = await inOrder("listed-only", ["0.9.12 files", "0.9.13 files", "0.9.13 out before release upload edge */next-*-fleetd-linux-x64 ", "0.9.12 out"]);
  expect([failed!.status, consistent(failed!)]).toMatchObject([1, { release: { build: "0.9.11" }, builds: ["0.9.13", "0.9.11"] }]);
  expect([older!.status, consistent(older!).builds]).toEqual([0, ["0.9.13", "0.9.11"]]);
});

test.concurrent("an older build gives way before leaving draft even when only the signed list has the newer build", async () => {
  const [, , failed, older] = await inOrder("signed-only", ["0.9.12 files", "0.9.13 files", "0.9.13 out before release upload edge */next-*-rollout.json", "0.9.12 out"]);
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

for (const file of ["release.signed", "rollout.signed"]) {
  test.concurrent(`a publish killed between the two names of ${file} holds up no later one, its own retry included`, async () => {
    const until = ["0.9.12 files", "0.9.13 files", `0.9.12 out before api -X PATCH */releases/edge/* -f name=${file} `];
    const [[, , killed, retry], [, , , next]] = await Promise.all([inOrder("killed", [...until, "0.9.12 out"]), inOrder("killed", [...until, "0.9.13 out"])]);
    expect([killed!.status, Object.keys(killed!.releases.edge!).filter((f) => f.endsWith(file) && !f.startsWith("next-"))]).toEqual([1, [expect.stringMatching(/^old-/)]]);
    expect([retry!.status, next!.status]).toEqual([0, 0]);
    offers(retry!, "0.9.12");
    offers(next!, "0.9.13");
  });
}
