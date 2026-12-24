// What an agent's token may do in its order's repos, by its kind of work (shared/repo_access.ts).
import { expect, test } from "bun:test";
import { GITHUB_APP_PERMISSIONS } from "../src/hub/github_app/app_rules.ts";
import { accessOf, githubPermissions, keptName, permissionsKey, readAs, seenBy, widerThan } from "../src/shared/repo_access.ts";

test("only a writer's work gets a token that writes", () => {
  expect(["write", "read", "review", "anything else"].map(accessOf)).toEqual(["write", "read", "read", "read"]);
});

test("a writer pushes, opens pull requests, changes workflows and starts runs; an agent that only reads does none of it", () => {
  expect(githubPermissions(GITHUB_APP_PERMISSIONS, "write")).toEqual({
    contents: "write", pull_requests: "write", issues: "write", workflows: "write", actions: "write", statuses: "read", checks: "read", metadata: "read",
  });
  const read = githubPermissions(GITHUB_APP_PERMISSIONS, "read");
  expect(read).toEqual({ contents: "read", pull_requests: "read", issues: "read", actions: "read", statuses: "read", checks: "read", metadata: "read" });
  expect(Object.values(read).every((level) => level === "read")).toBe(true);
});

test("no agent's token sets a commit status, whatever the App or its installation holds", () => {
  const apps = [GITHUB_APP_PERMISSIONS, [["statuses", "write"], ["contents", "write"]], [["statuses", "admin"]]] as const;
  const held: (Record<string, string> | undefined)[] = [undefined, { statuses: "write", contents: "write" }, { statuses: "admin" }, { statuses: "read" }];
  for (const app of apps) {
    for (const access of ["write", "read"] as const) {
      for (const has of held) expect(githubPermissions(app, access, has).statuses).toBe("read");
    }
  }
  expect(githubPermissions(GITHUB_APP_PERMISSIONS, "write", { contents: "write" }).statuses).toBeUndefined();
});

test("a token is asked with no more than its installation was given", () => {
  // An account that hasn't accepted workflows or actions yet, and gave contents to read alone.
  const held = { contents: "read", pull_requests: "write", issues: "write", statuses: "write", checks: "read", metadata: "read" };
  expect(githubPermissions(GITHUB_APP_PERMISSIONS, "write", held)).toEqual({
    contents: "read", pull_requests: "write", issues: "write", statuses: "read", checks: "read", metadata: "read",
  });
  expect(githubPermissions(GITHUB_APP_PERMISSIONS, "read", held)).toEqual({
    contents: "read", pull_requests: "read", issues: "read", statuses: "read", checks: "read", metadata: "read",
  });
});

test("an answer with anything above what was asked is wider; the same or less is not", () => {
  const asked = githubPermissions(GITHUB_APP_PERMISSIONS, "read");
  expect(widerThan(asked, asked)).toBe(false);
  expect(widerThan({ contents: "read" }, asked)).toBe(false);
  expect(widerThan({}, asked)).toBe(false);
  expect(widerThan({ ...asked, contents: "write" }, asked)).toBe(true);
  expect(widerThan({ ...asked, workflows: "write" }, asked)).toBe(true);
  expect(widerThan({ ...asked, administration: "read" }, asked)).toBe(true);
  expect(widerThan({ ...asked, contents: "something new" }, asked)).toBe(true);
  expect(widerThan({ ...asked, contents: null }, asked)).toBe(true);
  // GitHub adds metadata to every token.
  expect(widerThan({ metadata: "read" }, {})).toBe(false);
  expect(widerThan({ metadata: "write" }, {})).toBe(true);
  const writer = githubPermissions(GITHUB_APP_PERMISSIONS, "write");
  expect(widerThan({ ...writer, statuses: "write" }, writer)).toBe(true);
});

test("a read token is kept under a name of its own, and tokens are told apart by what they allow", () => {
  expect([keptName("GH_TOKEN", "write"), keptName("GH_TOKEN", "read")]).toEqual(["GH_TOKEN", "FLEETD_READ_GH_TOKEN"]);
  expect([keptName("FLEETD_GIT_TOKEN", "write"), keptName("FLEETD_GIT_TOKEN", "read")]).toEqual(["FLEETD_GIT_TOKEN", "FLEETD_READ_GIT_TOKEN"]);
  expect([readAs("FLEETD_READ_GH_TOKEN"), readAs("FLEETD_READ_GIT_TOKEN"), readAs("GH_TOKEN"), readAs("DEPLOY_TOKEN")]).toEqual(["GH_TOKEN", "FLEETD_GIT_TOKEN", undefined, undefined]);
  expect(permissionsKey({ contents: "read", actions: "read" })).toBe("actions:read,contents:read");
  expect(permissionsKey(githubPermissions(GITHUB_APP_PERMISSIONS, "read"))).not.toBe(permissionsKey(githubPermissions(GITHUB_APP_PERMISSIONS, "write")));
});

test("a session that only reads or reviews reads its order's read tokens under the usual names, and a writer never sees them", () => {
  const vars = { GH_TOKEN: "w-github", FLEETD_GIT_TOKEN: "w-git", FLEETD_READ_GH_TOKEN: "r-github", DEPLOY_KEY: "k" };
  expect(seenBy(vars, false)).toEqual({ GH_TOKEN: "w-github", FLEETD_GIT_TOKEN: "w-git", DEPLOY_KEY: "k" });
  // With no read token for a host yet, its name holds nothing: never the writer's.
  expect(seenBy(vars, true)).toEqual({ GH_TOKEN: "r-github", DEPLOY_KEY: "k" });
  expect(seenBy({ GH_TOKEN: "w-github" }, true)).toEqual({});
});
