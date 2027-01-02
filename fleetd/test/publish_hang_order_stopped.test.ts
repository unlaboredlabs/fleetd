// As publish_hang_order.test.ts, where a publish stopped partway or the signed list can't be read.
import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { consistent, drafts, inOrder, offers, setup, signed } from "./publish_hang_kit.ts";

setup();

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
