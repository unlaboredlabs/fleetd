// The commit author the workspace took from its linked GitHub account (hub/github_app/author.ts), for this node's
// agents: their sessions and worktrees read GIT_AUTHOR_* / GIT_COMMITTER_* from the node's own environment as each
// starts (node/sessions, node/worktree), so the hub's word reaches the next session without a restart. It replaces only
// an author `fleetd init` derived (FLEETD_GIT_IDENTITY_DERIVED=1 in the node's unit) or none at all: never one a person
// set with `fleetd init --git-identity` or a join line.

/** The variable `fleetd init` puts beside GIT_AUTHOR_* in a node's unit when it derived the author itself. */
export const DERIVED_ENV = "FLEETD_GIT_IDENTITY_DERIVED";

export type GitIdentity = { name: string; email: string };

/** A name and email git takes: one line each, no angle brackets, an email with an @. */
export function validIdentity(id: unknown): id is GitIdentity {
  if (typeof id !== "object" || id === null) return false;
  const { name, email } = id as Record<string, unknown>;
  const line = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max && !/[<>\r\n\0]/.test(v);
  return line(name, 200) && line(email, 320) && /^[^\s@]+@[^\s@]+$/.test(email);
}

/**
 * Puts `id` in `env` (the node's own process.env) and `sessions` (what new sessions start from) when the author there
 * was derived or is unset; says what it did.
 */
export function applyGitIdentity(
  env: Record<string, string | undefined>,
  id: unknown,
  sessions?: Record<string, string>,
): { ok: boolean; message: string } {
  if (!validIdentity(id)) return { ok: false, message: "the workspace sent no commit author git takes" };
  const set = (env.GIT_AUTHOR_EMAIL ?? env.GIT_COMMITTER_EMAIL ?? "").trim() !== "";
  if (set && env[DERIVED_ENV] !== "1") return { ok: true, message: "kept this machine's own commit author" };
  env.GIT_AUTHOR_NAME = id.name;
  env.GIT_COMMITTER_NAME = id.name;
  env.GIT_AUTHOR_EMAIL = id.email;
  env.GIT_COMMITTER_EMAIL = id.email;
  env[DERIVED_ENV] = "1";
  if (sessions) {
    sessions.GIT_AUTHOR_NAME = sessions.GIT_COMMITTER_NAME = id.name;
    sessions.GIT_AUTHOR_EMAIL = sessions.GIT_COMMITTER_EMAIL = id.email;
  }
  return { ok: true, message: `agents commit as ${id.name} <${id.email}>` };
}
