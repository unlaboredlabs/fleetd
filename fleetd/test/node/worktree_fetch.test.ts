import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDetached, git, knownCommit } from "../../src/node/worktree/index.ts";
import { tempHome } from "../helpers.ts";
import { gitRepo } from "./session-kit.ts";

const object = (repo: string, id: string) => join(repo, ".git/objects", id.slice(0, 2), id.slice(2));

// Reproduce a small fetch partway through unpack-objects. The commit and root tree are visible
// to rev-parse, but the nested tree or its file hasn't been written yet.
async function partialFetch(dir: string, missing = "tree", fork = false) {
  const origin = join(dir, "origin");
  const root = join(dir, "root");
  gitRepo(origin);
  await git(dir, ["clone", "-q", origin, root]);
  await git(root, ["config", "remote.origin.uploadpack", "echo fetch >>.git/fetches && git upload-pack"]);
  if (fork) {
    await git(dir, ["clone", "-q", origin, join(dir, "fork")]);
    await git(root, ["remote", "rename", "origin", "upstream"]);
    await git(root, ["remote", "add", "origin", join(dir, "fork")]);
    await git(root, ["remote", "set-url", "upstream", "https://github.com/acme/shop.git"]);
    await git(root, ["config", `url.file://${origin}.insteadOf`, "https://github.com/acme/shop.git"]);
  }
  mkdirSync(join(origin, "src"));
  writeFileSync(join(origin, "src/file"), "new");
  await git(origin, ["add", "src"]);
  await git(origin, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "change"]);
  const head = (await git(origin, ["rev-parse", "HEAD"])).trim();
  const tree = (await git(origin, ["rev-parse", "HEAD:src"])).trim();
  const visible = [head, (await git(origin, ["rev-parse", "HEAD^{tree}"])).trim()];
  if (missing === "blob") visible.push(tree);
  for (const id of visible) {
    mkdirSync(dirname(object(root, id)), { recursive: true });
    copyFileSync(object(origin, id), object(root, id));
  }
  expect(await knownCommit(root, head)).toBe(head);
  return { origin, root, head, tree, path: join(dir, "review"), fetches: () => readFileSync(join(root, ".git/fetches"), "utf8") };
}

test.each(["tree", "blob"])("a reviewer can start while another fetch is still unpacking a %s", async (missing) => {
  const home = tempHome();
  try {
    const { root, head, path, fetches } = await partialFetch(home.dir, missing);
    const base = await git(root, ["rev-parse", "origin/main"]);
    await ensureDetached(root, path, head);
    expect(readFileSync(join(path, "src/file"), "utf8")).toBe("new");
    expect((await git(path, ["rev-parse", "HEAD"])).trim()).toBe(head);
    await ensureDetached(root, join(home.dir, "other"), head);
    expect(fetches()).toBe("fetch\n");
    expect(await git(root, ["rev-parse", "origin/main"])).toBe(base);
    expect(existsSync(join(root, ".git/FETCH_HEAD"))).toBe(false);
    expect((await git(root, ["worktree", "list", "--porcelain"])).match(/^detached$/gm)).toHaveLength(2);
  } finally { home.done(); }
});

test("a known PR commit still unpacking comes from upstream when origin is a fork", async () => {
  const home = tempHome();
  try {
    const { root, head, path, fetches } = await partialFetch(home.dir, "tree", true);
    await ensureDetached(root, path, head, undefined, "https://github.com/acme/shop/pull/42");
    expect(readFileSync(join(path, "src/file"), "utf8")).toBe("new");
    expect(fetches()).toBe("fetch\n");
  } finally { home.done(); }
});

test("a tree missing on the remote too reports the checkout error once and leaves no worktree", async () => {
  const home = tempHome();
  try {
    const { origin, root, head, tree, path, fetches } = await partialFetch(home.dir);
    unlinkSync(object(origin, tree));
    const before = await git(root, ["worktree", "list", "--porcelain"]);
    await expect(ensureDetached(root, path, head)).rejects.toThrow(new RegExp(`unable to read tree.*${tree}`));
    expect(existsSync(path)).toBe(false);
    expect(await git(root, ["worktree", "list", "--porcelain"])).toBe(before);
    expect(fetches()).toBe("fetch\n");
  } finally { home.done(); }
});
