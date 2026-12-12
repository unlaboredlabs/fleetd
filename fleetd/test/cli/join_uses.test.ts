// A machine joining a workspace sets up what the workspace's models need and nothing else (the hub's welcome, kept in
// the node's home): a person who connected only OpenAI gets codex, not Claude Code with "log claude in, log gh in".
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Checklist } from "../../src/cli/setup/checklist.ts";
import type { Added } from "../../src/cli/setup/machine.ts";
import { machineLayout } from "../../src/cli/setup/machine_plan.ts";
import { keptUses, type SetUpDeps, setUpUses, Ui } from "../../src/cli/setup/wizard.ts";
import { JOIN_USES_ALL, JOIN_USES_FILE, type JoinUses } from "../../src/shared/node_link.ts";

const quiet = () => {
  const list = new Checklist();
  list.rich = false;
  return list;
};

const added = (claude: string, loggedIn = false): Added => ({
  machineId: "devbox",
  target: { host: "devbox", local: true },
  layout: machineLayout("/home/sam"),
  claude,
  loggedIn,
  notes: [],
});

/** Every program and login stood in, each call written down. */
function fakes(over: Partial<SetUpDeps> = {}) {
  const calls: string[] = [];
  let claude: string | undefined;
  const deps: SetUpDeps = {
    claude: async () => ((claude = "/home/sam/.local/bin/claude"), calls.push("install claude"), true),
    findClaude: () => claude,
    codex: async () => (calls.push("codex"), "/home/sam/.local/bin/codex"),
    agy: async () => (calls.push("agy"), "/home/sam/.local/bin/agy"),
    gh: async () => void calls.push("gh"),
    workerClaude: async (_ui, _list, a, account) => void calls.push(`claude login ${a.claude} ${account ?? "asked"}`),
    ...over,
  };
  return { calls, deps };
}

const run = async (uses: JoinUses, machine = added(""), over: Partial<SetUpDeps> = {}) => {
  const { calls, deps } = fakes(over);
  const list = quiet();
  await setUpUses(new Ui(false), list, machine, uses, deps);
  return { calls, list };
};

test("only OpenAI connected: codex, no Claude Code, no logins, no gh", async () => {
  const { calls, list } = await run({ models: ["openai"], gh: false });
  expect(calls).toEqual(["codex"]);
  expect(list.items.map((i) => i.title)).toEqual(["Installing Codex for OpenAI's models"]);
  expect(list.todos).toEqual([]);
});

test("Claude with no account of the workspace's: Claude Code installed, then its login", async () => {
  const { calls } = await run({ models: ["claude"], gh: false, claudeLogin: true });
  expect(calls).toEqual(["install claude", "claude login /home/sam/.local/bin/claude asked"]);
});

test("the workspace's Claude account reaches the machine: no login asked; Google's Antigravity and gh too", async () => {
  const { calls } = await run({ models: ["claude", "google"], gh: true }, added("/usr/local/bin/claude"));
  expect(calls).toEqual(["claude login /usr/local/bin/claude the workspace's Claude account", "agy", "gh"]);
});

test("a program that can't be installed now is left to its first session, not a failure", async () => {
  const { list } = await run({ models: ["openai"], gh: false }, added(""), { codex: () => Promise.reject(new Error("codex isn't installed here and fleetd couldn't install it: offline")) });
  expect(list.failures()).toEqual([]);
  expect(list.items).toEqual([expect.objectContaining({ title: "Codex for OpenAI's models", state: "warn" })]);
});

test("Claude Code's installer failing leaves its failed line and asks no login", async () => {
  const { calls } = await run({ models: ["claude"], gh: false, claudeLogin: true }, added(""), { claude: async () => false });
  expect(calls).toEqual([]);
});

test("the kept answer; a hub too old to say means everything, as before", () => {
  const home = mkdtempSync(join(tmpdir(), "join-uses-"));
  expect(keptUses(home)).toEqual(JOIN_USES_ALL);
  writeFileSync(join(home, JOIN_USES_FILE), JSON.stringify({ models: ["openai"], gh: false }));
  expect(keptUses(home)).toEqual({ models: ["openai"], gh: false });
  writeFileSync(join(home, JOIN_USES_FILE), "{");
  expect(keptUses(home)).toEqual(JOIN_USES_ALL);
});
