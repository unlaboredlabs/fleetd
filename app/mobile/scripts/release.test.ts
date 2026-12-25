// mobile-release.yml's builds and the over-the-air updates they take (D219): the update certificate turns them on
// (app.config.ts), and only a build from main is given it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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

/** An empty folder with these commands standing in for the real ones, and a job's environment file in it. */
const stand = (commands: Readonly<Record<string, string>>) => {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  mkdirSync(join(dir, "bin"));
  for (const [name, body] of Object.entries(commands)) writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { dir, env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env["PATH"] ?? ""}`, GITHUB_ENV: join(dir, "env"), GITHUB_STEP_SUMMARY: "" } };
};

describe("what a release sends fleetd's makers", () => {
  it("is switched on in one place, for every build and update, before the runtime version that keeps updates to such builds", () => {
    // What leaves the phone is what App Store Connect's and Google Play's privacy answers say: they change first.
    const setting = /^(?!\s*#).*EXPO_PUBLIC_FLEETD_SHARE_USAGE["']?\s*[:=](?![=+-])/mu;
    expect("  EXPO_PUBLIC_FLEETD_SHARE_USAGE: 1").toMatch(setting);
    const files = [...["workflows", "release"].flatMap((d) => readdirSync(new URL(`../../../.github/${d}`, import.meta.url)).map((f) => `${d}/${f}`))].filter((f) => /\.(?:ya?ml|sh|mjs|ts)$/u.test(f));
    expect(files.filter((f) => setting.test(read(f).replaceAll(/\$\{EXPO_PUBLIC_FLEETD_SHARE_USAGE:[^}]*\}/gu, "")))).toEqual(["release/mobile-env.sh"]);

    // The runtime version is resolved with it, and the job's later steps have it.
    const { dir, env } = stand({ npx: 'echo "shares=$EXPO_PUBLIC_FLEETD_SHARE_USAGE"', jq: "cat" });
    execFileSync("bash", [fileURLToPath(new URL("../../../.github/release/mobile-env.sh", import.meta.url)), "ios", "android"], { cwd: dir, env });
    expect(readFileSync(join(dir, "env"), "utf8").split("\n").filter((l) => !l.startsWith("FLEETD_"))).toEqual(["EXPO_PUBLIC_FLEETD_SHARE_USAGE=1", "RUNTIME_IOS=shares=1", "RUNTIME_ANDROID=shares=1", ""]);
  });

  it.each(["mobile-release", "build-release"])("goes without readable places, and says so, where %s has no key to upload the maps with", (name) => {
    const script = /HOG_PERSONAL_API_KEY: .*\n {8}run: \|\n((?: {10}.*\n)+)/u.exec(read(`workflows/${name}.yml`))?.[1];
    const run = (key: string) => {
      const { dir, env } = stand({ npx: 'echo "uploads: $*"' });
      mkdirSync(join(dir, "maps"));
      return execFileSync("bash", ["-e", "-c", script ?? "exit 1"], { cwd: dir, env: { ...env, HOG_PERSONAL_API_KEY: key }, encoding: "utf8" });
    };
    expect(run("")).toMatch(/^::warning::No POSTHOG_API_KEY secret: .*\n$/u);
    expect(run("a-key")).toMatch(/^uploads: --yes hog@\d+\.\d+\.\d+ error-tracking upload --kind hermes maps\n$/u);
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
