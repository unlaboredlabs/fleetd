// The join sets up gh (launch sweep, blocker 4): a joined machine clones a bot's private repo through gh's login, and
// without gh the add failed with "could not read Username" after the person had connected GitHub.
import { expect, test } from "bun:test";
import { Checklist } from "../../src/cli/setup/checklist.ts";
import { ensureGh, type GhDeps } from "../../src/cli/setup/gh_join.ts";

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
