import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// GitHub itself is the dependency here, regardless of where a bot's repos live.
// Count occurrences so another literal in one of these files also needs review.
const allowed = new Map<string, number>([
  // fleetd's homepage, installers and release feeds
  ["desktop/main/menu.ts", 1], ["desktop/main/joinHere.ts", 1], ["desktop/main/update-feed.ts", 1],
  ["fleetd/update/index.ts", 4], ["fleetd/update/rollout.ts", 1], ["fleetd/cli/setup/machine.ts", 2],
  // Downloads and installation instructions for pinned tools
  ["fleetd/cli/setup/detect.ts", 3], ["fleetd/cli/setup/gh_join.ts", 1], ["fleetd/hub/doctor/checks.ts", 1],
  ["fleetd/node/device/pins.ts", 1], ["fleetd/node/desktop/mac/agent_desktop.ts", 1],
  ["fleetd/node/runner/codex_release.ts", 2], ["fleetd/node/runner/opencode_release.ts", 1], ["fleetd/sandbox/providers/recipe.ts", 1],
  // GitHub App installation, account examples and API endpoint
  ["desktop/renderer/screens/github/AdminGithub.tsx", 1], ["desktop/renderer/screens/github/words.ts", 1], ["fleetd/cli/github_app.ts", 2],
  ["fleetd/hub/mcp/descriptions.ts", 1], ["fleetd/hub/train/gh_api.ts", 1],
  // GitHub skills and the benchmark mirror
  ["fleetd/hub/skills/source.ts", 4], ["fleetd/hub/train/bench_store.ts", 2], ["fleetd/hub/train/bench_mirror.ts", 1],
]);

test("bot repo addresses live in shared/git_host.ts", () => {
  const extra: string[] = [];
  for (const area of ["fleetd", "desktop", "mobile"]) {
    const cwd = join(import.meta.dir, "../..", area === "fleetd" ? area : `app/${area}`, "src");
    for (const file of new Bun.Glob("**/*.{ts,tsx,js,jsx}").scanSync({ cwd })) {
      if (/\.(test|spec)\./.test(file)) continue;
      const path = `${area}/${file}`;
      const code = readFileSync(join(cwd, file), "utf8").replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, "");
      const count = code.match(/github\\*\.com\\*\//gi)?.length ?? 0;
      if (count > (allowed.get(path) ?? 0)) extra.push(path);
    }
  }
  expect(extra).toEqual([]);
});
