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
