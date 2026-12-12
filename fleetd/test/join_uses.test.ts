// What a machine joining the workspace sets up (the hub's welcome), and what holds a machine back from work: a person
// who connected only OpenAI links their computer without Claude Code, its login or gh, and the machine isn't held back
// for a Claude it doesn't run.
import { expect, test } from "bun:test";
import { ClaudeAccountStore } from "../src/hub/claude_accounts/index.ts";
import { companies, githubRepos, joinUses, usesClaude } from "../src/hub/link/join_uses.ts";
import { verdictOf } from "../src/hub/link/server.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { signedInAgain } from "../src/hub/leads/signed_in.ts";
import { systemClock } from "../src/shared/clock.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { JOIN_USES_ALL, joinUsesOf } from "../src/shared/node_link.ts";

const key = {
  endpoint: "http://proxy.devbox.test:8317",
  sealedOn: [{ machineId: "devbox", fingerprint: "ab12cd34" }],
  updatedAt: "2026-11-08T10:00:00.000Z",
  updatedBy: { personId: "p-own", name: "Own" },
};

let n = 0;
const repo = (db: HubDb, repoKey: string | null) => {
  const project = `p${++n}`;
  db.conn
    .query("INSERT INTO repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id, repo_key) VALUES ('devbox', ?1, 'site', 'devbox', ?1, ?2)")
    .run(project, repoKey);
};

test("a fresh workspace, nothing connected: Claude Code and its login, as Get started asks for Claude first", () => {
  const db = HubDb.memory();
  expect(companies(db)).toEqual(["claude"]);
  expect(joinUses(db)).toEqual({ models: ["claude"], gh: false, claudeLogin: true });
});

test("only OpenAI connected: codex alone, no Claude Code, no login, no gh", () => {
  const db = HubDb.memory();
  new ClaudeAccountStore(db).putOpenaiKey(key);
  expect(joinUses(db)).toEqual({ models: ["openai"], gh: false });
  expect(usesClaude(db)).toBe(false);
});

test("the workspace's Claude key seals to each machine: Claude Code without a login; Google adds Antigravity", () => {
  const db = HubDb.memory();
  const store = new ClaudeAccountStore(db);
  store.putHubApi({ sealedOn: [{ machineId: "devbox", fingerprint: "sha256:aa" }], updatedAt: "2026-11-08T10:00:00.000Z" } as never);
  store.putGeminiKey(key);
  expect(joinUses(db)).toEqual({ models: ["claude", "google"], gh: false });
});

test("gh only once a bot's repo is on GitHub", () => {
  const db = HubDb.memory();
  repo(db, null);
  repo(db, "gitlab.com/sam/site");
  expect(githubRepos(db)).toBe(false);
  repo(db, "github.com/sam/site");
  expect(githubRepos(db)).toBe(true);
  expect(joinUses(db).gh).toBe(true);
});

test("a database that can't be read answers what a join set up before: everything", () => {
  const db = HubDb.memory();
  db.conn.close();
  const said = console.error;
  console.error = () => {};
  try {
    expect(joinUses(db)).toEqual(JOIN_USES_ALL);
  } finally {
    console.error = said;
  }
});

test("the welcome's answer as the node reads it", () => {
  expect(joinUsesOf({ models: ["openai"], gh: false })).toEqual({ models: ["openai"], gh: false });
  expect(joinUsesOf({ models: ["claude"], gh: true, claudeLogin: true })).toEqual({ models: ["claude"], gh: true, claudeLogin: true });
  expect(joinUsesOf({ models: ["claude"], gh: true, claudeLogin: "yes" })).toEqual({ models: ["claude"], gh: true });
  expect(joinUsesOf({ models: "claude", gh: true })).toBeUndefined();
  expect(joinUsesOf(undefined)).toBeUndefined();
});

test("no company connected and claude logged out: degraded for its login, so Get started says Connect a model", () => {
  expect(verdictOf({ login: "logged_out" }, usesClaude(HubDb.memory()))).toEqual({ problem: "claude is not logged in on this machine", cause: "claude_login" });
});

test("a workspace that runs no Claude isn't held back by a machine's missing or logged-out claude", () => {
  const db = HubDb.memory();
  new ClaudeAccountStore(db).putOpenaiKey(key);
  expect(verdictOf({ login: "logged_out" }, usesClaude(db))).toBeUndefined();
  expect(verdictOf({ problem: "claude is not installed on this machine" }, usesClaude(db))).toBeUndefined();
});

test("a machine that installs Claude Code at its first Claude session, holding the workspace's account, is ready", () => {
  expect(verdictOf({ problem: "claude is not installed on this machine", installsOnUse: true })).toBeUndefined();
  expect(verdictOf({ login: "logged_in" })).toBeUndefined();
});

test("connecting OpenAI or Google asks every linked machine again, so one held for Claude's login comes online at once", () => {
  const hub = new Hub({ home: "", listen: { host: "127.0.0.1", port: 0 } }, HubDb.memory(), systemClock);
  // A hub with no link yet makes none.
  signedInAgain(hub);
  expect(hub.peek("link")).toBeUndefined();
  let asked = 0;
  hub.area("link", () => ({ recheckRunners: () => void asked++ }));
  signedInAgain(hub);
  expect(asked).toBe(1);
});
