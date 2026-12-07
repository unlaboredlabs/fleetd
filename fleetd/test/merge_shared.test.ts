// Two bots on one GitHub repo share its merge train (W845): its merge mode is one for both, each bot's settings say
// which and with whom, and a pick in either changes it for both. An archived bot shares nothing.
import { expect, test } from "bun:test";
import { mergeModeOf, setArchived, setMergeMode } from "../src/hub/project_lead/store.ts";
import * as repos from "../src/hub/repos/store.ts";
import { trainArea } from "../src/hub/train/index.ts";
import { repoVerifying } from "../src/hub/train/verify.ts";
import { type Answer, gh, node, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const person = key("operate", { human: true, person: { personId: "p-ada", name: "Ada" } });
const web = { machineId: "devbox", projectId: "web" };
const shop = { machineId: "devbox", projectId: "shop" };
const docs = { machineId: "devbox", projectId: "docs" };

/** Web and Shop, each with acme/shop in a folder of its own; Docs on another repo. */
async function twoBots(answer?: Answer) {
  const k = kit();
  // Ada is an admin: a bot's merge mode is the workspace's admins' (W926).
  k.hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p-ada', 'Ada', 'admin', 0)");
  const n = await node(k, ["repos"], answer);
  for (const [id, title, root] of [["web", "Web", "/home/me/src/shop"], ["shop", "Shop", "/home/me/src/shop-2"], ["docs", "Docs", "/home/me/docs"]] as const) {
    n.event({ type: "project_upserted", projectId: id, title, workspaceRoot: root, updatedAt: AT });
  }
  await settle();
  // Bound as adding a checkout binds it: the repo and base its work lands on, then its own repo.
  for (const [id, repoKey] of [["web", "github.com/acme/shop"], ["shop", "github.com/acme/shop"], ["docs", "github.com/acme/docs"]] as const) {
    k.hub.db.conn
      .query("INSERT INTO work_projects (machine_id, project_id, repo_key, base, updated_ms) VALUES ('devbox', ?1, ?2, 'main', 0)")
      .run(id, repoKey);
    repos.ensureOwn(k.hub.db.conn, { machineId: "devbox", projectId: id }, undefined);
  }
  return k;
}

const settings = async (k: Awaited<ReturnType<typeof twoBots>>, r: typeof web) => (await k.ok(person, "project_settings_get", r)).settings;

test("a bot that takes a repo other bots share takes its train's mode, and its PRs go by that train's mode", async () => {
  // Docs takes acme/shop by path: a free checkout of it, cloned before.
  const k = await twoBots((call) =>
    call.op === "repo_inspect" && call.path === "/home/me/src/shop-old"
      ? { ok: { kind: "repo_facts", exists: true, isGit: true, remote: "git@github.com:acme/shop.git", defaultBranch: "main", workflowFiles: [] } }
      : undefined,
  );
  gh(k, { "repos/acme/shop": { default_branch: "main", allow_squash_merge: true } });
  await k.ok(person, "project_settings_set", { ...web, mergeMode: "verify_after" });
  await k.ok(person, "project_repo_add", { ...docs, path: "/home/me/src/shop-old" });
  expect(mergeModeOf(k.hub.db.conn, docs)).toBe("verify_after");
  expect((await settings(k, docs)).mergeShared).toMatchObject({ mode: "verify_after" });
  // The train goes by the repo's train for every PR on it, whichever bot it is from.
  const { train } = trainArea(k.hub);
  train.records.ensureTrain("acme/shop", web, 0);
  setMergeMode(k.hub.db.conn, shop, "test_first");
  expect(repoVerifying(train, "acme/shop", shop)).toBe(true);
});

test("when the bot a repo's train is bound to is archived, the train moves to a live bot sharing it, so a pick reaches its PRs", async () => {
  const k = await twoBots();
  const { train } = trainArea(k.hub);
  // The repo's train is Shop's; then Shop is archived, and Web, still on the repo, picks how it merges.
  train.records.ensureTrain("acme/shop", shop, 0);
  setArchived(k.hub.db.conn, shop, 1);
  await k.ok(person, "project_settings_set", { ...web, mergeMode: "verify_after" });
  expect(mergeModeOf(k.hub.db.conn, shop)).toBe("test_first");
  // Web's PRs go by Web's pick: the train is Web's now.
  expect(repoVerifying(train, "acme/shop", web)).toBe(true);
  expect(train.records.train("acme/shop")?.projectRef).toEqual(web);
  // A step that names only the train's own bot finds the live one too.
  train.records.rebindTrain("acme/shop", shop);
  expect(train.trainProject("acme/shop", shop)).toEqual(web);
});
