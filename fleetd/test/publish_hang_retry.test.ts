// An edge build whose publish was cut off or couldn't read what is out, and is run again: published for real as
// publish_hang.test.ts does it.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRollout } from "../src/update/rollout.ts";
import { afterSigned, consistent, drafts, inOrder, offers, releasesAt, setup, signed, type Published, type Step } from "./publish_hang_kit.ts";

setup();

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
