// A repository made on GitHub for a bot, on its lead's `repo_create` (src/projects/calls.ts), with the team's own
// connection: on an organization, a token of the team's installation there, asking only for `CREATE_PERMISSION`; on a
// person's own account, the token of that person's GitHub sign-in, since GitHub lets nobody else make a repository
// there. It is made with a README as its first commit (auto_init), so its clone is an ordinary repository; nothing is
// pushed here. Once made, the installation's reach is read again: the bot's repo gets the same token for that
// repository alone as every repo bot (./app.ts `installationToken`).
//
// Both need the App's Administration permission, which an installation grants only once its account's admin accepts
// it: a refusal names it and the one page where it is granted, never a token to paste or a repository to make by hand.
import { githubSaid, type RepoCreateCall } from "fleetd/hub/projects/repo_create_rules";
import { ToolError } from "fleetd/shared/errors";
import type { Service } from "../area.ts";
import { appJwt, appOf, CREATE_PERMISSION, type Deps, githubOf, installSettingsUrl, mint, readRows, reaches, testApp } from "./app.ts";
import { GithubError } from "./client.ts";
import { accounts, userToken } from "./people.ts";

export type Created = { full: string; url: string; private: boolean };

/** What the permission is called on GitHub's pages. */
export const PERMISSION_WORDS = `"Administration" (Read and write)`;

/** What a lead does when no GitHub is connected: its chat gets the Connect GitHub button. */
const CONNECT_FIRST =
  `Send this fleetd-block in your reply: {"v":1,"kind":"ask","connect":"github","question":"<what you need GitHub for>"}. It shows a Connect GitHub button, or who can press it. ` +
  "You're woken once GitHub is connected, then make the repo again. Don't send the person to Settings";

const refused = (message: string, fix: string) => new ToolError("failed", message, fix);

/** The installation `owner` names, or the team's one: refused with the fix when there is none, or several to pick from. */
async function installFor(deps: Deps, service: Service, team: string, owner: string | undefined) {
  const app = appOf(deps);
  const read = await readRows(deps, service, team);
  if (!read) throw refused("The workspace's GitHub connection couldn't be read just now.", "Ask again in a minute");
  const rows = read.filter((r) => !r.suspended);
  const connect = `${deps.endpoints.web}/apps/${app.slug}/installations/new`;
  if (rows.length === 0) throw refused("GitHub isn't connected for this workspace.", CONNECT_FIRST);
  if (owner === undefined) {
    if (rows.length === 1) return rows[0]!;
    throw new ToolError("invalid", `The workspace's GitHub reaches several accounts: ${rows.map((r) => r.account).join(", ")}.`, "Ask the person which one, and give it as owner");
  }
  const row = rows.find((r) => r.account.toLowerCase() === owner.toLowerCase());
  if (!row) throw refused(`fleetd's GitHub App isn't installed on ${owner}.`, `${owner}'s GitHub admin installs it at ${connect}, then ask again`);
  return row;
}

/** Why the installation can't make a repository, with its one fix; undefined when it can. */
async function missing(deps: Deps, service: Service, id: number, account: string, settings: string): Promise<ToolError | undefined> {
  const app = appOf(deps);
  const github = githubOf(deps, service);
  const auth = { bearer: appJwt(app, service.clock.now()) };
  const has = (body: unknown) => ((body as { permissions?: Record<string, string> } | null)?.permissions ?? {})[CREATE_PERMISSION] === "write";
  if (has(await github.rest("GET", `/app/installations/${id}`, { auth }))) return undefined;
  if (!has(await github.rest("GET", "/app", { auth }))) {
    return refused(
      `fleetd's GitHub App doesn't ask GitHub for the ${PERMISSION_WORDS} permission yet, so it can't create repositories: fleetd fixes that, and nothing on ${account} can grant it.`,
      "Tell the person so, in those words, and never ask them for a token. If they want the repo now, they can make it on GitHub themselves and you add it with repo_add url",
    );
  }
  return refused(
    `Creating a repo on ${account} needs the ${PERMISSION_WORDS} permission, which ${account}'s GitHub connection hasn't granted fleetd's App yet.`,
    `${account}'s GitHub admin accepts it at ${settings} (Review request), then ask again`,
  );
}

/**
 * Makes `owner/name` on GitHub with the team's connection, with a README as its first commit; throws a `ToolError`
 * whose words the lead tells the person when it can't: a permission not granted (and where it is), an account not
 * connected, a name taken. Holds no transaction while GitHub answers; no token leaves this function.
 */
export async function createRepo(deps: Deps, service: Service, team: string, input: RepoCreateCall): Promise<Created> {
  const install = await installFor(deps, service, team, input.owner);
  const id = Number(install.installation_id);
  const account = install.account;
  const settings = installSettingsUrl(deps, account, install.account_type, id);
  const full = `${account}/${input.name}`;
  const lacking = await missing(deps, service, id, account, settings);
  if (lacking) throw lacking;
  const github = githubOf(deps, service, team);
  const body = { name: input.name, private: input.private, auto_init: true, ...(input.description !== undefined ? { description: input.description } : {}) };
  let bearer: string;
  let path: string;
  if (install.account_type === "Organization") {
    bearer = (await mint(github, appOf(deps), id, service.clock.now(), undefined, { [CREATE_PERMISSION]: "write", metadata: "read" })).value;
    path = `/orgs/${account}/repos`;
  } else {
    // A person's own account: only their own sign-in makes a repository there.
    const person = await service.db.transaction(team, async (tx) =>
      [...(await accounts(tx)).entries()].find(([, a]) => a.login.toLowerCase() === account.toLowerCase() && a.lapsed !== true)?.[0],
    );
    const token = person === undefined ? undefined : await userToken(deps, service, team, person);
    if (!token) {
      throw refused(
        `${account} is a personal GitHub account: a repo there is created with its owner's own GitHub sign-in, and ${account} hasn't connected theirs to this workspace.`,
        `${account}'s owner connects GitHub in Settings › Account › GitHub in their fleetd app, then ask again`,
      );
    }
    bearer = token.token;
    path = "/user/repos";
  }
  const got = await github.send("POST", `${deps.endpoints.api}${path}`, { auth: { bearer }, body });
  if (got.status === 422 && /already exists/i.test(githubSaid(got.body))) {
    throw new ToolError("invalid", `${full} already exists on GitHub.`, `Ask the person for another name, or add that one with repo_add url ${full}`);
  }
  // GitHub's words for a permission the token lacks; any other refusal (an organization's policy on who makes
  // repositories, or on public ones, GitHub's 422) is the account's own setting, said in GitHub's words, never the
  // App's page.
  if (got.status === 403 && /not accessible by integration/i.test(githubSaid(got.body))) {
    throw refused(`GitHub refused to create ${full}: it needs the ${PERMISSION_WORDS} permission on ${account}.`, `${account}'s GitHub admin grants it at ${settings}, then ask again`);
  }
  if (got.status >= 400 && got.status < 500) {
    const why = githubSaid(got.body) || "it gave no reason";
    throw refused(`GitHub refused to create ${full} (${got.status}): ${why}.`, `Tell the person GitHub's words: ${account}'s own settings on GitHub decide this, and its admin changes them there, or they pick another account`);
  }
  if (got.status < 200 || got.status >= 300) throw new GithubError(`GitHub refused to create ${full} (${got.status}): ${githubSaid(got.body)}`, got.status);
  const made = (got.body ?? {}) as { full_name?: unknown; html_url?: unknown; private?: unknown };
  const name = typeof made.full_name === "string" ? made.full_name : full;
  const created = { full: name, url: typeof made.html_url === "string" ? made.html_url : `${deps.endpoints.web}/${name}`, private: made.private === true };
  // Read where the installation reaches now: one on chosen repositories may not take the new one.
  await testApp(deps, service, team);
  if (!(await service.db.transaction(team, (tx) => reaches(tx, name)))) {
    throw refused(
      `Created ${name} on GitHub, but ${account}'s connection gives fleetd's App only the repositories chosen there, and not this one.`,
      `${account}'s GitHub admin adds ${name} under Repository access at ${settings}; then add it with repo_add url ${name}`,
    );
  }
  return created;
}
