// As publish_hang_app.test.ts, and what edge and nightly then hold: the app's packages, its disk image and the checksums.
import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inOrder, nightlyMatches, setup, sideBySide, with11, type Published } from "./publish_hang_kit.ts";

setup();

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
