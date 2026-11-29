// The join sets up gh (launch sweep, blocker 4): a joined machine clones a bot's private repo through gh's login, and
// without gh the add failed with "could not read Username" after the person had connected GitHub.
import { expect, test } from "bun:test";
import { Checklist } from "../../src/cli/setup/checklist.ts";
import { checksumFor, ensureGh, ghAsset, ghVersionOf, GH_VERSION, older, type GhDeps } from "../../src/cli/setup/gh_join.ts";

const quiet = () => {
  const list = new Checklist();
  list.rich = false;
  return list;
};

const deps = (over: Partial<GhDeps> & { installs?: string[] } = {}): GhDeps => ({
  find: () => undefined,
  install: () => Promise.resolve({ bin: "/home/sam/.local/bin/gh" }),
  status: () => ({ ok: false }),
  login: () => false,
  ...over,
});

test("a current gh that is logged in is left as it is", async () => {
  let installs = 0;
  const list = quiet();
  await ensureGh(list, () => Promise.resolve(false), deps({
    find: () => ({ bin: "/usr/bin/gh", printed: "gh version 2.83.0 (2025-11-04)" }),
    install: () => (installs++, Promise.resolve({ bin: "x" })),
    status: () => ({ ok: true, account: "sam" }),
  }));
  expect(installs).toBe(0);
  expect(list.items).toEqual([{ title: "gh", state: "done", detail: "logged in as sam: bots here can add your private repos" }]);
});

test("no gh, or one too old for the merge train, gets GitHub's own release; a person at the terminal logs it in", async () => {
  for (const found of [undefined, { bin: "/usr/bin/gh", printed: "gh version 2.45.0 (2024-03-04)" }]) {
    let logged = false;
    const used: string[] = [];
    const list = quiet();
    await ensureGh(list, () => Promise.resolve(true), deps({
      find: () => found,
      status: (bin) => (used.push(bin), { ok: logged }),
      login: (bin) => (used.push(bin), (logged = true)),
    }));
    expect(used.every((b) => b === "/home/sam/.local/bin/gh")).toBe(true);
    expect(list.items.at(-1)).toMatchObject({ title: "gh", state: "done" });
  }
});

test("nobody at the terminal: the login is left on the list with its line, and the join goes on", async () => {
  const list = quiet();
  await ensureGh(list, () => Promise.resolve(false), deps());
  expect(list.items.map((i) => [i.title, i.state])).toEqual([[`Installing gh ${GH_VERSION}`, "done"], ["gh", "skipped"]]);
  expect(list.todos).toEqual([["log gh in so bots on this machine can add private repos", "/home/sam/.local/bin/gh auth login"]]);
});

test("an install that can't be done warns with why and how, and never stops the join", async () => {
  const list = quiet();
  await ensureGh(list, () => Promise.resolve(true), deps({ install: () => Promise.resolve({ why: "GitHub answered 503 for gh 2.106.0" }) }));
  expect(list.items).toHaveLength(1);
  expect(list.items[0]).toMatchObject({ state: "warn", fix: "install gh from https://cli.github.com, then run gh auth login" });
  expect(list.items[0]?.detail).toContain("isn't installed, and fleetd couldn't install it: GitHub answered 503");
});

test("versions, release files and checksums", () => {
  expect(ghVersionOf("gh version 2.45.0 (2024-03-04)\nhttps://github.com/cli/cli/releases/tag/v2.45.0")).toBe("2.45.0");
  expect(ghVersionOf("command not found")).toBeUndefined();
  expect([older("2.45.0", "2.53.0"), older("2.53.0", "2.53.0"), older("2.106.0", "2.53.0"), older("3.0.0", "2.99.9")]).toEqual([true, false, false, false]);
  expect(ghAsset("linux", "x64")).toEqual({ name: `gh_${GH_VERSION}_linux_amd64.tar.gz`, zip: false });
  expect(ghAsset("darwin", "arm64")).toEqual({ name: `gh_${GH_VERSION}_macOS_arm64.zip`, zip: true });
  expect(ghAsset("linux", "ia32")).toBeUndefined();
  expect(checksumFor("abc  gh_1_linux_amd64.tar.gz\ndef  gh_1_macOS_arm64.zip\n", "gh_1_macOS_arm64.zip")).toBe("def");
});
