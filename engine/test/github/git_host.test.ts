import { expect, test } from "bun:test";
import { type Deps, githubOf, installationToken, mint, renamedTo, reposToken } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { pullsPage } from "../../src/github/pulls.ts";
import { scopedToken } from "../../src/github/scoped.ts";
import { cloneCall } from "../../src/projects/discover.ts";
import { githubApp } from "../../src/projects/seams.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import { database, instance, team } from "../harness.ts";
import { bound, standIn } from "./standin.ts";

test("another host's repo never reaches GitHub, even with an installation on the same owner and name", async () => {
  const db = await database();
  const gh = standIn();
  const deps: Deps = { app: gh.app, endpoints: { api: gh.url, web: gh.url }, sealing: { open, seal } };
  const id = await team(db, "a");
  const one = await instance(db, "one", { areas: [githubArea(deps)] });
  try {
    const { service } = one;
    const install = { id: 21, account: "acme", all: true, repos: ["acme/web"] };
    gh.installs = [install];
    await bound(db.admin, id, install);
    const app = githubApp(deps);
    const github = githubOf(deps, service);
    for (const repo of ["git.cafe/acme/web", "origin.cursor.com/acme/web"]) {
      expect(await installationToken(deps, service, id, repo)).toBeUndefined();
      expect(await reposToken(deps, service, id, ["acme/web", repo])).toBeUndefined();
      expect(await renamedTo(deps, service, id, repo)).toBeUndefined();
      await expect(mint(github, gh.app, install.id, service.clock.now(), repo)).rejects.toThrow("GitHub");
      await expect(scopedToken(deps, service, "unused", service.clock.now(), [repo], "write")).rejects.toThrow("GitHub");
      await expect(pullsPage(github, { bearer: "unused" }, repo, false)).rejects.toThrow("GitHub");
      await expect(github.merge(repo, 1, { sha: "abc", method: "merge" }, { bearer: "unused" })).rejects.toThrow("GitHub");
      expect(await app.get(service, id, `repos/${repo}`)).toBeUndefined();
      const clone = await cloneCall(service, id, "m1", "add", `https://${repo}.git`, "/tmp/web", app);
      expect(clone.token).toBeUndefined();
    }
    expect(gh.asked).toHaveLength(0);
    expect(gh.minted.size).toBe(0);
    expect(await installationToken(deps, service, id, "acme/web")).toBeDefined();
    expect(gh.asked.length).toBeGreaterThan(0);
    // A cached token must not make a mixed request succeed either.
    expect(await reposToken(deps, service, id, ["acme/web", "git.cafe/acme/web"])).toBeUndefined();
  } finally {
    await one.stop();
    gh.stop();
    await db.drop();
  }
});
