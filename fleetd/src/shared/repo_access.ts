// What an agent's token for its order's repos allows, by its kind of work: the one place that says it, for the hub,
// the node and the cloud. A writer pushes its branch, opens and updates its pull request, changes workflow files and
// starts a run again, answers and labels issues, and reads checks. An agent that only reads or reviews gets the same
// repos with nothing but reading: a reviewer's verdict reaches the pull request through the workspace, never its token.
//
// The two travel apart. A writer's is the order's `GH_TOKEN` (`FLEETD_GIT_TOKEN` on GitCafe and Origin), as before. A
// read one is kept under a name of fleetd's own no session is given (`READ_NAMES`), and a session launched with
// `repoAccess: "read"` sources a script of its own in which the usual name holds that token and never the writer's.

/** What a session may do in its order's repos with the token fleetd hands it. */
export type RepoAccess = "write" | "read";

/** The access of a task of `kind`: only a writer's work pushes or opens anything. */
export const accessOf = (kind: string): RepoAccess => (kind === "write" ? "write" : "read");

/** The order variables a read token is kept under on a node, by the name its sessions read it as. */
export const READ_NAMES: Readonly<Record<string, string>> = { GH_TOKEN: "FLEETD_READ_GH_TOKEN", FLEETD_GIT_TOKEN: "FLEETD_READ_GIT_TOKEN" };

/** The name an order's token of `access` is kept under on its node; `name` is the one its sessions read. */
export const keptName = (name: string, access: RepoAccess): string => (access === "read" ? (READ_NAMES[name] ?? name) : name);

/** The name a session reads the variable kept as `name`; undefined when `name` isn't a read token's. */
export const readAs = (name: string): string | undefined => Object.keys(READ_NAMES).find((n) => READ_NAMES[n] === name);

/**
 * An order's variables as a session reads them, by name. A writer's: all but the read tokens. One that only reads or
 * reviews (`read`): the same, with each token's name holding the order's read token, or nothing while it has none.
 */
export function seenBy(vars: Readonly<Record<string, string>>, read: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(vars)) {
    if (readAs(name) !== undefined || (read && name in READ_NAMES)) continue;
    out[name] = value;
  }
  if (read) {
    for (const [name, kept] of Object.entries(READ_NAMES)) {
      const value = vars[kept];
      if (typeof value === "string" && value !== "") out[name] = value;
    }
  }
  return out;
}

const LEVELS = ["read", "write", "admin"];
const level = (v: string | undefined) => (v === undefined ? -1 : LEVELS.indexOf(v));

/** GitHub permissions with no read level: a read token leaves them out. Reading a workflow file is reading contents. */
const WRITE_ONLY = ["workflows"];
/** What no agent's token holds above reading: a commit status is how the merge train gives its verdict. */
const HUB_ONLY = ["statuses"];

/**
 * The GitHub permissions a token of `access` is asked with, from the App's own (`app`, as [name, level] pairs): a
 * writer's is the App's with commit statuses read-only; a read one has each at read. With `held`, what the installation
 * was given, never more than that: GitHub refuses a token asked for a permission its installation lacks.
 */
export function githubPermissions(app: readonly (readonly [string, string])[], access: RepoAccess, held?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, most] of app) {
    if (access === "read" && WRITE_ONLY.includes(name)) continue;
    let asked = access === "read" || HUB_ONLY.includes(name) ? "read" : most;
    if (held !== undefined) {
      const has = level(held[name]);
      if (has < 0) continue;
      if (has < level(asked)) asked = LEVELS[has]!;
    }
    out[name] = asked;
  }
  return out;
}

/** Whether `granted` (GitHub's answer for a token) allows anything `asked` doesn't: such a token is never handed on. */
export function widerThan(granted: Readonly<Record<string, unknown>>, asked: Readonly<Record<string, string>>): boolean {
  // GitHub adds reading a repository's metadata to every token.
  return Object.entries(granted).some(([name, v]) => !(name === "metadata" && v === "read") && (typeof v !== "string" || level(v) < 0 || level(v) > level(asked[name])));
}

/** `permissions` as one string, for telling apart tokens kept by what they allow. */
export const permissionsKey = (permissions: Readonly<Record<string, string>>): string =>
  Object.keys(permissions)
    .sort()
    .map((k) => `${k}:${permissions[k]}`)
    .join(",");
