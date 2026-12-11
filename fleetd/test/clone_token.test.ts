// A repo added on a joined machine clones with the workspace's GitHub App token, sealed to that machine's box key: no
// `gh auth login` there. A repo the App doesn't reach goes without one, through the machine's own login as before.
import { expect, test } from "bun:test";
import { clones } from "../src/hub/projects/add.ts";
import { githubApps } from "../src/hub/github_app/index.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { openSealed, publicKeyOf } from "../src/shared/sealed_box.ts";
import type { SessionCall } from "../src/shared/sessions.ts";
import { gh, node, settle } from "./project-kit.ts";
import { AT, key, kit } from "./work-kit.ts";

const operate = key("operate");
const shop = { kind: "repo_facts" as const, exists: true, isGit: true, remote: "https://github.com/acme/shop", defaultBranch: "main", workflowFiles: [] };
const none = { kind: "repo_facts" as const, exists: false, isGit: false, workflowFiles: [] };

async function devbox(reaches: (repo: string) => string | undefined) {
  const k = kit();
  clones(k.hub);
  const cloned = new Set<string>();
  const n = await node(k, ["repos", "project_env_copy"], (call: SessionCall) => {
    if (call.op === "repo_inspect") return { ok: cloned.has(call.path) ? shop : none };
    if (call.op === "repo_clone") {
      cloned.add(call.dest);
      return { ok: shop };
    }
    return undefined;
  });
  const box = crypto.getRandomValues(new Uint8Array(32));
  store(k.hub).machineUpsert({ machineId: "devbox", name: "devbox", nodeVersion: "1", status: "online", lastSeenAt: AT, boxPubKey: Buffer.from(publicKeyOf(box)).toString("base64") } as never);
  githubApps(k.hub).tokenFor = async (repo: string) => reaches(repo);
  n.event({ type: "project_upserted", projectId: "notes", title: "Notes", workspaceRoot: "/home/me/notes", updatedAt: AT });
  gh(k, { "repos/acme/shop": { default_branch: "main", allow_squash_merge: true } });
  await settle();
  const clone = async () => {
    await k.ok(operate, "project_repo_add", { machineId: "devbox", projectId: "notes", url: "acme/shop" });
    await settle();
    return n.calls.find((c) => c.op === "repo_clone") as Extract<SessionCall, { op: "repo_clone" }>;
  };
  return { clone, box };
}

test("a repo the App reaches: its token goes with the clone, sealed so only the machine opens it", async () => {
  const { clone, box } = await devbox((repo) => (repo === "acme/shop" ? "ghs_workspace" : undefined));
  const call = await clone();
  expect(call.url).toBe("https://github.com/acme/shop");
  expect(call.token).toBeDefined();
  expect(call.token).not.toContain("ghs_workspace");
  expect(new TextDecoder().decode(openSealed(box, new Uint8Array(Buffer.from(call.token!, "base64")))!)).toBe("ghs_workspace");
});

test("a repo the App doesn't reach clones without one", async () => {
  const { clone } = await devbox(() => undefined);
  expect((await clone()).token).toBeUndefined();
});
