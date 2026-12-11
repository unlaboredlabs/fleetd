// fleetd cloud's web app goes out per merge (.github/workflows/web-bundle.yml): built stamped with its commit, packed,
// signed and put on edge by its contract, so the cloud serves a page-only change within minutes of the desktop app.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const yaml = (name: string) => Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as Record<string, any>;

test("the web bundle has a workflow of its own, after each merge that changed the desktop app, publishing only from main", () => {
  const w = yaml("web-bundle.yml");
  expect(w.on.push).toEqual({ branches: ["main"], paths: ["app/desktop/**"] });
  expect(String(w.concurrency.group)).toContain("'web-bundle'");
  expect(String(w.concurrency["cancel-in-progress"])).toContain("github.ref != 'refs/heads/main'");
  expect(w.jobs.publish.needs).toEqual(["check", "build"]);
  expect(w.jobs.publish.if).toBe("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  const build = (w.jobs.build.steps as { run?: string }[]).map((s) => s.run ?? "").join("\n");
  // Stamped with its commit, which the page compares to switch only to a newer build.
  expect(build).toContain('FLEETD_WEB_BUILD="$at.$GITHUB_SHA"');
  expect(build).toContain("scripts/web-bundle.ts pack");
  const publish = (w.jobs.publish.steps as { run?: string }[]).map((s) => s.run ?? "").join("\n");
  // The archive before the manifest that names it, and never over a newer commit's of its contract.
  expect(publish.indexOf('"$dir/$archive"')).toBeLessThan(publish.indexOf('"$dir/$manifest"'));
  expect(publish).toContain('newer "$RUNNER_TEMP/held.json"');
  // The signing job checks out only what signing runs, never npm's packages.
  expect(JSON.stringify(w.jobs.publish)).not.toContain("pnpm");
});
