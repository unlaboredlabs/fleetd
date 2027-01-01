// Two edge builds side by side that both built the desktop app of one change, published for real as publish_hang.test.ts
// does it: it goes out once, whichever step stops.
import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feedBuild } from "../../.github/release/rollout.ts";
import { pulled } from "../../app/desktop/src/main/update-stage.ts";
import { parseRollout } from "../src/update/rollout.ts";
import { consistent, drafts, inOrder, offers, setup, signed, with11, type Published } from "./publish_hang_kit.ts";

setup();

/** What edge lists, each build with the version of the app it carries, and the build whose app the feeds offer. */
const carried = (p: Published) => {
  const list = parseRollout(signed(p, "rollout"));
  const feed = (pulled?: string) => feedBuild({ ...list, builds: list.builds.map((b) => (b.build === pulled ? { ...b, appPulledAt: "2026-12-25T00:00:00Z" } : b)) }, 100, Date.now(), (b) => p.releases[`build-${b}`]!["latest-mac.yml"] !== undefined);
  return { apps: list.builds.map((b) => [b.build, b.appVersion?.split("+")[0]]), now: feed(), pulled: ["0.9.12", "0.9.13"].map(feed) };
};
/** Nightly's checksums are those of the files it holds. */
const nightlyMatches = (p: Published) => {
  const files = p.releases.nightly!;
  const lines = [...files.SHA256SUMS!.matchAll(/^(\S+) {2}(\S+)$/gm)];
  expect(lines.length).toBeGreaterThan(0);
  for (const [, sum, file] of lines) expect([file, sum]).toEqual([file, new Bun.CryptoHasher("sha256").update(Buffer.from(files[file!] ?? "", "latin1")).digest("hex")]);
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
  nightlyMatches(second!);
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
    nightlyMatches(last);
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
  nightlyMatches(last!);
  nightlyMatches(kept[3]!);
});

test.concurrent("the app goes out again when its build was started to make it anew, and nothing does while GitHub won't say whether it is out", async () => {
  const forced = await inOrder("forced", sideBySide, undefined, { sameApp: true, more: { FORCE_APP: "true" } });
  offers(forced.at(-1)!, "0.9.13");
  nightlyMatches(forced.at(-1)!);
  for (const call of ["api repos/*/commits", "api repos/*/compare/"]) {
    const [, , was, unsure] = await inOrder(`unsure-app-${call.length}`, [...sideBySide.slice(0, 3), `0.9.13 out 502 ${call}`], undefined, { sameApp: true });
    expect([unsure!.status, unsure!.log]).toEqual([1, expect.stringContaining("couldn't read whether edge has this commit's desktop app already")]);
    expect(unsure!.releases).toEqual(was!.releases);
    nightlyMatches(unsure!);
  }
});

test.concurrent("the checksums name the app that is carried on, wherever the publish that put it out stopped", async () => {
  // Before the checksums change names on edge, after them but before the signed release does, and on nightly.
  for (const stop of ["before api -X PATCH */releases/edge/* -f name=old-*-SHA256SUMS ", "before release upload edge */next-*-release.json ", "before api -X PATCH */releases/nightly/* -f name=old-*-SHA256SUMS "]) {
    const [, , stopped, next] = await inOrder("sums", [...sideBySide.slice(0, 2), `0.9.12 out ${stop}`, "0.9.13 out"], undefined, { sameApp: true });
    expect([stop, stopped!.status, next!.status]).toEqual([stop, 1, 0]);
    for (const tag of ["edge", "nightly"]) {
      const files = next!.releases[tag]!;
      expect([stop, tag, files["fleetd-desktop-linux-amd64.deb"]]).toEqual([stop, tag, "the Debian app of 0.9.12\n"]);
      for (const [, sum, file] of files.SHA256SUMS!.matchAll(/^(\S+) {2}(\S+)$/gm)) expect([stop, tag, file, sum]).toEqual([stop, tag, file, new Bun.CryptoHasher("sha256").update(Buffer.from(files[file!]!, "latin1")).digest("hex")]);
    }
    nightlyMatches(next!);
  }
});

test.concurrent("nightly gets the app its release names after a publish was killed between two names of a package, and no checksums while GitHub fails", async () => {
  const until = (file: string) => [...sideBySide.slice(0, 2), `0.9.12 out before api -X PATCH */releases/nightly/* -f name=${file} `];
  const right = (p: Published) => {
    const files = p.releases.nightly!;
    nightlyMatches(p);
    expect(JSON.parse(files["release.json"]!).appVersion).toStartWith("0.9.12+");
    expect([files["fleetd-app-linux-x64.tar.gz"], files["fleetd-desktop-linux-amd64.deb"]]).toEqual(["the old CLIs' app of 0.9.12\n", "the Debian app of 0.9.12\n"]);
  };
  const [[, , killed, next], [, , , unread, again]] = await Promise.all([
    inOrder("package", [...until("fleetd-app-linux-x64.tar.gz"), "0.9.13 out"], undefined, { sameApp: true }),
    inOrder("package", [...until("fleetd-desktop-linux-amd64.deb"), "0.9.13 out 502 release view nightly --json assets", "0.9.13 out"], undefined, { sameApp: true }),
  ]);
  expect([killed!.status, "fleetd-app-linux-x64.tar.gz" in killed!.releases.nightly!, next!.status]).toEqual([1, false, 0]);
  right(next!);
  expect([unread!.status, unread!.releases.nightly!.SHA256SUMS, again!.status]).toEqual([1, killed!.releases.nightly!.SHA256SUMS, 0]);
  right(again!);
});

test.concurrent("an app built without its disk image goes out with the one that was listed last, though that build's publish stopped before edge held it", async () => {
  // 0.9.13's publish stops before edge holds anything of it as well, and its own release has the image for 0.9.14.
  await Promise.all(([["no-image", []], ["no-image-twice", ["before 99 release upload edge */next-*-fleetd-linux-x64 \n"]]] as const).map(async ([name, again]) => {
    const { dir, commit, one, now } = await with11(name, true);
    commit("0.9.12");
    commit("0.9.13");
    commit("0.9.14", false);
    const run = async (build: string, step: "files" | "out", hangs = "") => {
      writeFileSync(join(dir, "hangs"), hangs);
      return now(await one(build, build !== "0.9.14", { SIM_HANG: "1", NO_DMG: String(build === "0.9.13") }, step));
    };
    const whole = (p: Published, build: string) => {
      expect([name, build, p.status, p.log]).toEqual([name, build, 0, expect.any(String)]);
      for (const tag of ["edge", "nightly"]) {
        const files = p.releases[tag]!;
        expect([tag, JSON.parse(files["release.json"]!).build, files["fleetd-desktop-macos-universal.dmg"], files["fleetd-desktop-linux-amd64.deb"]]).toEqual([tag, build, "the Mac app of 0.9.12\n", "the Debian app of 0.9.13\n"]);
        for (const [, sum, file] of files.SHA256SUMS!.matchAll(/^(\S+) {2}(\S+)$/gm)) expect([tag, file, sum]).toEqual([tag, file, new Bun.CryptoHasher("sha256").update(Buffer.from(files[file!] ?? "", "latin1")).digest("hex")]);
      }
      nightlyMatches(p);
    };
    await run("0.9.12", "files");
    await run("0.9.13", "files");
    expect((await run("0.9.12", "out", "before 99 release upload edge */next-*-rollout.json\n")).status).toBe(1);
    for (const hangs of again) expect((await run("0.9.13", "out", hangs)).status).toBe(1);
    if (again.length === 0) whole(await run("0.9.13", "out"), "0.9.13");
    await run("0.9.14", "files");
    whole(await run("0.9.14", "out"), "0.9.14");
  }));
});

test.concurrent("a stopped publish doesn't hold up the ones after it when Apple's ticket reached the Mac app on edge and nightly in between", async () => {
  const { dir, commit, one, now } = await with11("stapled", true);
  commit("0.9.12", false);
  commit("0.9.13", false);
  const run = async (build: string, step: "files" | "out", hangs = "") => {
    writeFileSync(join(dir, "hangs"), hangs);
    return now(await one(build, false, { SIM_HANG: "1" }, step));
  };
  const zip = "fleetd-desktop-macos-universal.zip";
  const sum = (bytes: string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const old = { [zip]: "the Mac app of 0.9.11, zipped\n", [`${zip}.blockmap`]: "its blocks\n" };
  for (const tag of ["edge", "nightly"]) {
    writeFileSync(join(dir, "releases", tag, `${zip}.blockmap`), old[`${zip}.blockmap`]!);
    appendFileSync(join(dir, "releases", tag, "SHA256SUMS"), `${sum(old[`${zip}.blockmap`]!)}  ${zip}.blockmap\n`);
  }
  await run("0.9.12", "files");
  const stopped = await run("0.9.12", "out", "before 99 release upload edge */next-*-rollout.json\n");
  expect(stopped.status).toBe(1);
  expect(stopped.releases["build-0.9.12"]!.SHA256SUMS).toContain(`  ${zip}.blockmap\n`);
  // What macos-staple.sh leaves: the zip with its ticket, its blockmap, and their lines in the checksums, on both.
  for (const tag of ["edge", "nightly"]) {
    let sums = stopped.releases[tag]!.SHA256SUMS!;
    for (const [file, was] of Object.entries(old)) {
      expect([file, stopped.releases[tag]![file]]).toEqual([file, was]);
      writeFileSync(join(dir, "releases", tag, file), `stapled ${file}\n`);
      sums = sums.replace(sum(was), sum(`stapled ${file}\n`));
    }
    writeFileSync(join(dir, "releases", tag, "SHA256SUMS"), sums);
  }
  await run("0.9.13", "files");
  const next = await run("0.9.13", "out");
  expect([next.status, next.log]).toEqual([0, expect.any(String)]);
  for (const tag of ["edge", "nightly"]) expect([tag, JSON.parse(next.releases[tag]!["release.json"]!).build, next.releases[tag]![zip]]).toEqual([tag, "0.9.13", `stapled ${zip}\n`]);
  for (const file of Object.keys(old)) expect(next.releases.nightly!.SHA256SUMS).toContain(`${sum(`stapled ${file}\n`)}  ${file}\n`);
  nightlyMatches(next);
});
