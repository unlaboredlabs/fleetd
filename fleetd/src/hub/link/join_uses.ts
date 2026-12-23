// What a machine of this workspace needs set up, by what the workspace uses: the agent program of each model company
// it connected (Claude Code for Claude, Antigravity for Google, Codex for OpenAI), and gh where a bot's repo is on GitHub.
// A joining machine reads it in the hub's welcome (shared/node_link.ts `JoinUses`) and installs only those, so a person
// who connected only OpenAI isn't sent through Claude Code and its login. The link reads it too: a machine whose
// Claude Code is missing or logged out isn't held back from work when the workspace runs no Claude (server.ts).
import { githubRepoOfKey } from "../../shared/git_host.ts";
import { JOIN_USES_ALL, type JoinUses, type ModelCompany } from "../../shared/node_link.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { ConnectionStore } from "../connections/store.ts";
import { ModelAccountStore, PROVIDERS } from "../model_accounts/index.ts";
import * as repos from "../repos/store.ts";
import type { HubDb } from "../store/db.ts";

/** Whether the workspace holds a Claude account (its key, or anyone's subscription) that it seals to each machine. */
const claudeAccount = (claude: ClaudeAccountStore) => claude.hubApi() !== undefined || claude.subscriptions().size > 0;

/** The model companies the workspace connected: a workspace key, or anyone's own sign-in. Nothing connected reads as
 * Claude, the default, which a machine's own `claude` login also connects (and which Get started asks for first). */
export function companies(db: HubDb): ModelCompany[] {
  const out: ModelCompany[] = [];
  const claude = new ClaudeAccountStore(db);
  if (claudeAccount(claude)) out.push("claude");
  for (const p of PROVIDERS) {
    if (p.hubKey(claude) !== undefined || new ModelAccountStore(db, p).subscriptions().size > 0) out.push(p.name);
  }
  // An added endpoint is something connected, and no company: its models need no company's program or login.
  return out.length === 0 && new ConnectionStore(db.conn).all().length === 0 ? ["claude"] : out;
}

/** Whether the workspace runs Claude: a Claude problem on a machine (not installed, logged out) only holds it back then. */
export const usesClaude = (db: HubDb): boolean => companies(db).includes("claude");

/** Whether any bot's repo is on GitHub: a joined machine clones it with gh's login (node/actions/clone.ts), as only the
 * workspace's own runner gets the GitHub App's tokens. */
export function githubRepos(db: HubDb): boolean {
  for (const list of repos.allByProject(db.conn).values()) {
    if (list.some((r) => githubRepoOfKey(r.repoKey?.toLowerCase()) !== undefined)) return true;
  }
  return false;
}

/** What the welcome tells a joining machine to set up. Read failures say the old answer: everything. */
export function joinUses(db: HubDb): JoinUses {
  try {
    const models = companies(db);
    const login = models.includes("claude") && !claudeAccount(new ClaudeAccountStore(db));
    return { models, gh: githubRepos(db), ...(login ? { claudeLogin: true } : {}) };
  } catch (error) {
    console.error("node link: what the workspace uses wasn't read:", error);
    return JOIN_USES_ALL;
  }
}
