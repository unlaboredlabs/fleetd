// mobile-release.yml's builds and the over-the-air updates they take (D219): the update certificate turns them on
// (app.config.ts), and only a build from main is given it.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFingerprintAsync } from "@expo/fingerprint";
import { describe, expect, it } from "vitest";

const mobile = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(new URL(`../../../.github/${path}`, import.meta.url), "utf8");
const workflow = readFileSync(new URL("../../../.github/workflows/mobile-release.yml", import.meta.url), "utf8");

describe("a release build from a branch", () => {
  it("takes no over-the-air updates, so it runs its own JavaScript rather than main's", () => {
    // TestFlight build 27, from #1871's branch, changed no native file: it had main's runtime version, and main's next
    // edge update replaced its JavaScript, so a real iPhone Duo showed main's one-pane layout, not the branch's.
    const given = workflow.match(/^\s*UPDATES_CERT_PEM:.*$/gmu) ?? [];
    expect(given).toEqual(["  UPDATES_CERT_PEM: ${{ github.ref == 'refs/heads/main' && vars.UPDATES_CERT_PEM || '' }}"]);
  });
});

describe("what a release sends fleetd's makers", () => {
  it("is nothing until the stores' privacy answers say it: no release sets the flag", () => {
    // Changing this test is the step that says App Store Connect's and Play's answers were changed first (mobile-env.sh).
    const setting = /^(?!\s*#).*EXPO_PUBLIC_FLEETD_SHARE_USAGE["']?\s*[:=](?![=+-])/mu;
    expect("  EXPO_PUBLIC_FLEETD_SHARE_USAGE: 1").toMatch(setting);
    expect('  echo "EXPO_PUBLIC_FLEETD_SHARE_USAGE=1" >> "$GITHUB_ENV"').toMatch(setting);
    const files = [...["workflows", "release"].flatMap((d) => readdirSync(new URL(`../../../.github/${d}`, import.meta.url)).map((f) => `${d}/${f}`))].filter((f) => /\.(?:ya?ml|sh|mjs|ts)$/u.test(f));
    expect(files).toContain("release/mobile-env.sh");
    for (const file of files) expect(read(file).replaceAll(/\$\{EXPO_PUBLIC_FLEETD_SHARE_USAGE:[^}]*\}/gu, ""), file).not.toMatch(setting);
  });

  it("is read with a map under the id the app gives, without our source's text, and never published with the update", () => {
    const script = fileURLToPath(new URL("../../../.github/release/mobile-maps.mjs", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "maps-"));
    mkdirSync(join(dir, "dist/js"), { recursive: true });
    const map = { version: 3, debugId: "x", mappings: "AAAA", names: [], sourcesContent: ["secret"], sources: ["/App.tsx", "/desktop/src/shared/clock.ts", "/fleetd/src/shared/git_host.ts", "/Users/runner/work/fleetd/fleetd/app/mobile/src/push.ts", "/node_modules/react/index.js"] };
    writeFileSync(join(dir, "dist/js/index.hbc"), "bytecode");
    writeFileSync(join(dir, "dist/js/index.hbc.map"), JSON.stringify(map));
    writeFileSync(join(dir, "dist/metadata.json"), JSON.stringify({ fileMetadata: { ios: { bundle: "js/index.hbc", assets: [] } } }));
    execFileSync("node", [script, "build", "android", "131", join(dir, "dist/js/index.hbc.map"), join(dir, "maps")]);
    execFileSync("node", [script, "export", join(dir, "dist"), join(dir, "maps")]);
    expect(existsSync(join(dir, "dist/js/index.hbc.map"))).toBe(false);
    // As expo-updates names the launch asset (updates.ts).
    const md5 = createHash("md5").update("bytecode").digest("hex");
    for (const id of ["android-131", md5]) {
      expect(JSON.parse(readFileSync(join(dir, `maps/${id}.map`), "utf8"))).toEqual({
        version: 3, mappings: "AAAA", names: [], chunk_id: id,
        sources: ["app/mobile/App.tsx", "app/desktop/src/shared/clock.ts", "fleetd/src/shared/git_host.ts", "app/mobile/src/push.ts", "app/mobile/node_modules/react/index.js"],
      });
    }
  });
});

describe("the caches a phone build starts from", () => {
  const ci = read("workflows/ci.yml");
  const actions = { ios: read("actions/mobile-ios-cache/action.yml"), android: read("actions/mobile-android/action.yml") };
  // A job of a workflow, from its key to the next one's.
  const job = (yaml: string, name: string) => yaml.match(new RegExp(`^  ${name}:\\n(?:(?:    .*)?\\n)+`, "mu"))![0];

  it("are written by ci.yml on main alone: a job that holds the signing keys only reads them", () => {
    for (const [name, action] of [["ios", "mobile-ios-cache"], ["android", "mobile-android"]] as const) {
      const release = job(workflow, name);
      expect(release).toContain(`uses: ./.workflow/.github/actions/${action}\n`);
      expect(release, name).not.toMatch(/uses: (?:actions\/cache(?:\/save)?@|gradle\/)|^ *save:/mu);
      expect(actions[name], action).not.toMatch(/uses: actions\/cache(?:\/save)?@/u);
      const saves = job(ci, name).split(/^ {6}- /mu).filter((step) => step.includes("actions/cache/save@"));
      expect(saves.length, name).toBeGreaterThan(0);
      for (const step of saves) expect(step).toMatch(/^if: github\.ref == 'refs\/heads\/main' && /u);
    }
    expect(actions.android).toContain("cache-read-only: ${{ inputs.save != 'true' ||");
    expect(job(ci, "android")).toContain("save: ${{ github.ref == 'refs/heads/main' }}");
  });

  it("hold the JavaScript an update's export has transformed too, saved on main by a job without a secret", () => {
    const runtime = job(workflow, "runtime");
    expect(runtime).not.toMatch(/secrets\./u);
    expect(runtime.match(/^.*\n.*actions\/cache(?:\/save)?@/gmu)).toEqual([expect.stringMatching(/^ {6}- if: github\.ref == 'refs\/heads\/main' && [^\n]+\n.*\/save@$/u)]);
  });

  it("reuse no JavaScript once a package, a patch, Metro's config or any size of an image has changed or been renamed", () => {
    const runtime = job(workflow, "runtime");
    expect(runtime).toContain("key: metro-export-${{ steps.javascript.outputs.key }}\n");
    expect(runtime).not.toContain("restore-keys");
    const dir = mkdtempSync(join(tmpdir(), "metro-key-"));
    const app = join(dir, "app/mobile");
    for (const folder of ["assets", "patches"]) mkdirSync(join(app, folder), { recursive: true });
    const files = ["package-lock.json", "metro.config.js", "patches/a.patch", "assets/dither.png", "assets/dither@2x.png"];
    for (const file of files) writeFileSync(join(app, file), file);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    // The steps themselves, run in a checkout: the name each gives the kept JavaScript.
    const steps = {
      update: [runtime.match(/^ {6}- id: javascript\n {8}run: (.+)$/mu)![1]!, app],
      android: [actions.android.match(/^ {6}run: \|\n((?: {8}.*\n)*.*EXPO_METRO_CACHE_RESTORE_DIR=.*\n)/mu)![1]!, dir],
    };
    const names = () => {
      execFileSync("git", ["add", "-A", "app"], { cwd: dir });
      return Object.values(steps).map(([step, cwd]) => {
        const out = join(dir, "out");
        writeFileSync(out, "");
        execFileSync("bash", ["-e", "-c", step!], { cwd, env: { ...process.env, CCACHE_DIR: "", GITHUB_WORKSPACE: dir, RUNNER_TEMP: dir, GITHUB_ENV: out, GITHUB_OUTPUT: out } });
        const name = readFileSync(out, "utf8").trim();
        expect(name).toMatch(/^(?:key=|EXPO_METRO_CACHE_RESTORE_DIR=.*\/\.ccache\/metro-)[0-9a-f]{64}$/u);
        return name;
      });
    };
    const seen = [names()];
    expect(names()).toEqual(seen[0]);
    const differs = (what: string) => {
      const now = names();
      for (const before of seen) now.forEach((name, i) => expect(name, `${Object.keys(steps)[i]}: ${what}`).not.toBe(before[i]));
      seen.push(now);
    };
    for (const file of files) {
      writeFileSync(join(app, file), "new");
      differs(file);
    }
    renameSync(join(app, "assets/dither@2x.png"), join(app, "assets/dither@2x.android.png"));
    differs("a size of an image for one system only");
  });

  it("are saved by an Android build that had none and no ccache either", () => {
    const dir = mkdtempSync(join(tmpdir(), "metro-"));
    for (const folder of ["app/mobile", "output"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, "output/transform"), "");
    const step = job(ci, "android").match(/^ {6}- name: Metro's cache\n.*\n {8}run: \|\n((?: {10}.*\n)+)/mu)![1]!;
    const restored = join(dir, ".ccache/metro-1");
    const save = () => execFileSync("bash", ["-e", "-c", step], { cwd: join(dir, "app/mobile"), env: { ...process.env, GITHUB_WORKSPACE: dir, EXPO_METRO_CACHE_RESTORE_DIR: restored, EXPO_METRO_CACHE_OUTPUT_DIR: join(dir, "output") } });
    save();
    expect(existsSync(join(restored, "transform"))).toBe(true);
  });

  it("are main's last night's for the nightly simulator app, or none", () => {
    const nightly = job(read("workflows/mac.yml"), "mobile");
    expect(nightly).not.toMatch(/secrets\.|actions\/cache(?!\/restore@)/u);
    // The pods' downloads are the ones main's archive saved: another path or key would never find them.
    const pods = (text: string) => text.match(/path: \|\n((?: *~\/Library\/Caches\/.*\n)+ *key: ios-pods-.*)$/mu)![1]!.replace(/^ +/gmu, "");
    expect(pods(nightly)).toBe(pods(actions.ios));
    expect(nightly).toMatch(/^ {6}- name: Pack the compiled files\n {8}id: pack\n {8}if: github\.ref == 'refs\/heads\/main' && inputs\.metro == ''\n/mu);
    // For Intel Macs' simulators too: people download the app.
    expect(read("release/ios-build.sh")).not.toMatch(/\bARCHS=|ONLY_ACTIVE_ARCH=/u);

    const step = nightly.match(/^ {6}- name: Last night's compiled files\n(?:.*\n)*? {8}run: \|\n((?: {10}.*\n)+)/mu)![1]!;
    const artifact = (id: number, branch: string, repository = 1, expired = false) => ({ id, expired, workflow_run: { head_branch: branch, repository_id: 1, head_repository_id: repository } });
    // A stand-in for gh, which answers with the list, and with each artifact's own zip.
    const restore = (artifacts: object[], damaged = false) => {
      const dir = mkdtempSync(join(tmpdir(), "kept-"));
      mkdirSync(join(dir, "bin"));
      mkdirSync(join(dir, "repo"));
      writeFileSync(join(dir, "list.json"), JSON.stringify({ artifacts }));
      writeFileSync(join(dir, "bin/gh"), `#!/usr/bin/env bash
case "$2" in
*/zip) id=\${2%/zip}; id=\${id##*/}; mkdir -p ${dir}/$id/.xcode-cas/cas; echo $id > ${dir}/$id/.xcode-cas/cas/from
  tar --zstd -cf ${dir}/$id/kept.tzst -C ${dir}/$id .xcode-cas; ${damaged ? `truncate -s 60 ${dir}/$id/kept.tzst;` : ""} python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); z.write(sys.argv[2], "kept.tzst"); z.close()' ${dir}/$id.zip ${dir}/$id/kept.tzst; cat ${dir}/$id.zip;;
*) jq -r "$4" ${dir}/list.json;;
esac
`, { mode: 0o755 });
      const { status } = spawnSync("bash", ["-e", "-c", step], { cwd: dir, env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_WORKSPACE: join(dir, "repo"), RUNNER_TEMP: dir } });
      expect(status).toBe(0);
      const from = join(dir, "repo/.xcode-cas/cas/from");
      return existsSync(from) ? readFileSync(from, "utf8").trim() : existsSync(join(dir, "repo/.xcode-cas")) ? "remains" : null;
    };
    expect(restore([artifact(9, "main", 2), artifact(8, "feature"), artifact(7, "main", 1, true), artifact(6, "main"), artifact(5, "main")])).toBe("6");
    expect(restore([artifact(9, "main", 2), artifact(8, "feature")])).toBeNull();
    expect(restore([])).toBeNull();
    expect(restore([artifact(6, "main")], true)).toBeNull();
  });

  it("find React Native's own NDK installed: ci.yml's Android build names its version", () => {
    const version = readFileSync(new URL("../node_modules/react-native/gradle/libs.versions.toml", import.meta.url), "utf8").match(/^ndkVersion = "(.+)"$/mu)![1];
    expect(job(ci, "android")).toContain(`"ndk;${version}"`);
  });

  it("and the script that builds with them come from the workflow's own commit: a release of an earlier one lacks them", () => {
    for (const name of ["ios", "android"]) {
      const release = job(workflow, name);
      const [app, tools] = release.split(/^ {6}- /mu).filter((step) => step.startsWith("uses: actions/checkout@"));
      expect(app, name).toContain("ref: ${{ inputs.sha || github.sha }}");
      expect(tools, name).toContain("path: .workflow\n");
      expect(tools, name).not.toMatch(/^ *ref:/mu);
      expect(release, name).not.toMatch(/uses: \.\/\.github\/|\/\.\.\/\.github\/release\/ios-build\.sh/u);
    }
    expect(job(workflow, "ios")).toContain("../../.workflow/.github/release/ios-build.sh archive ");
  });

  it("hold what a release looks for: ci.yml builds Android for the same processors, with the same Gradle plugins", () => {
    // Gradle's keys and the C++ compiler's include folders both change with the build script's classpath.
    const android = job(ci, "android");
    expect(android).toContain("|| 'armeabi-v7a,arm64-v8a,x86,x86_64' }}");
    expect(android).toMatch(/FLEETD_GOOGLE_SERVICES_FILE=\S+ npx expo prebuild --platform android --clean/u);
    expect(job(workflow, "android")).not.toContain("reactNativeArchitectures");
  });

  it("cost an iPhone build its time at most: one that fails on what the cache held is made again without it", () => {
    const script = fileURLToPath(new URL("../../../.github/release/ios-build.sh", import.meta.url));
    const jsi = "node_modules/expo-modules-jsi/apple/Products/ExpoModulesJSI.xcframework/ios-arm64";
    // A checkout with a stand-in for xcodebuild: it notes whether it was given the kept slice and the cache, makes the
    // slice when it wasn't, and fails with `failure` while the cache is on.
    const checkout = (failure = "") => {
      const dir = mkdtempSync(join(tmpdir(), "archive-"));
      mkdirSync(join(dir, "bin"));
      writeFileSync(join(dir, "bin/xcodebuild"), `#!/usr/bin/env bash
slice=kept; [ -s ${jsi}/.build-hash ] || { slice=built; mkdir -p ${jsi}; echo hash > ${jsi}/.build-hash; echo code > ${jsi}/binary; }
caching=NO; case " $* " in *" COMPILATION_CACHE_ENABLE_CACHING=YES "*) caching=YES; mkdir -p "$GITHUB_WORKSPACE/.xcode-cas/cas";; esac
echo "$caching $slice $(cat ${jsi}/binary)" >> "$GITHUB_WORKSPACE/builds"
[ -e "$EXPO_METRO_CACHE_RESTORE_DIR/transform" ] && touch "$GITHUB_WORKSPACE/reused" || rm -f "$GITHUB_WORKSPACE/reused"
touch "$EXPO_METRO_CACHE_OUTPUT_DIR/transform"
if [ $caching = YES ] && [ -n "$FAILURE" ]; then echo "$FAILURE"; exit 65; fi
`, { mode: 0o755 });
      return (fails = failure) => {
        const env = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GITHUB_WORKSPACE: dir, RUNNER_TEMP: dir, FAILURE: fails.replace("$PWD", dir) };
        writeFileSync(join(dir, "builds"), "");
        execFileSync("rm", ["-rf", join(dir, "node_modules")]);
        const { status } = spawnSync(script, ["archive", join(dir, "app.xcarchive")], { cwd: dir, env });
        return { dir, ok: status === 0, builds: readFileSync(join(dir, "builds"), "utf8").trim().split("\n") };
      };
    };
    const build = checkout();
    expect(build()).toMatchObject({ ok: true, builds: ["YES built code"] });
    const { dir, ...second } = build();
    expect(second).toEqual({ ok: true, builds: ["YES kept code"] });
    writeFileSync(join(dir, ".xcode-cas/jsi/binary"), "damaged");
    expect(build()).toMatchObject({ ok: true, builds: ["YES built code"] });
    expect(build("error: cannot read the cache")).toMatchObject({ ok: true, builds: ["YES kept code", "NO built code"] });

    // The transformed JavaScript, only while the packages and every size of every image are the same.
    const reused = () => (build(), existsSync(join(dir, "reused")));
    mkdirSync(join(dir, "assets"));
    for (const file of ["assets/dither.png", "assets/dither@2x.png", "package-lock.json"]) {
      writeFileSync(join(dir, file), "new");
      expect([reused(), reused()], file).toEqual([false, true]);
    }

    // The same with a file the build put there itself; the source's own error is the author's, at once.
    const other = checkout();
    other();
    expect(other("$PWD/build/x.swiftinterface:1:2: error: Invalid UTF-8")).toMatchObject({ ok: true, builds: ["YES kept code", "NO built code"] });
    other();
    expect(other("$PWD/modules/tint/ios/Tint.swift:1:2: error: no such name")).toMatchObject({ ok: false, builds: ["YES kept code"] });
    // Nothing was restored: nothing to blame on the cache.
    expect(checkout("error: no such scheme")()).toMatchObject({ ok: false, builds: ["YES built code"] });
  }, 30_000);

  it("are saved anew when anything the native app is built from changes", async () => {
    // What the runtime versions are made of: a new kind of native input shows up there first. Not the images (nothing
    // compiles them) nor what npm installs (the lockfile names it).
    const { sources } = await createFingerprintAsync(mobile, { platforms: ["ios", "android"], silent: true });
    const paths = sources.flatMap((s) => (s.type === "contents" ? [] : [s.type === "dir" ? `${s.filePath}/file` : s.filePath]));
    const native = paths.filter((p) => !/^node_modules\/|^assets\/|^\.gitignore$/u.test(p));
    expect(native).toContain("patches/file");
    for (const [platform, action] of Object.entries(actions)) {
      const key = action.match(/^ *key: (?:ios-cas2|ccache)-.*$/mu)![0];
      const globs = [...key.matchAll(/'([^']+)'/gu)].map((m) => m[1]!);
      const covers = (path: string) => globs.some((g) => (g.endsWith("/**") ? path.startsWith(g.slice(0, -2)) : path === g));
      expect(native.filter((p) => !covers(`app/mobile/${p}`)), platform).toEqual([]);
      for (const file of ["package-lock.json", "package.json", "app.config.ts"]) expect(globs).toContain(`app/mobile/${file}`);
    }
    // Xcode with its SDKs, and the build's settings.
    expect(actions.ios).toMatch(/key: ios-cas2-\$\{\{ steps\.xcode\.outputs\.version \}\}.*'\.github\/release\/ios-build\.sh'/u);
  }, 30_000);
});
