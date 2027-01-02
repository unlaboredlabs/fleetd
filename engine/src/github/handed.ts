// What fleetd's App handed out for the team, as rows in `github_handed_tokens` any instance reads: every installation
// token minted for something outside the service's own memory (./app.ts `reposToken`: a lead's computer, an order's
// agents, a clone on one of fleetd's computers, the train's calls) and every person's token
// narrowed for an order's agents (./sessions.ts `narrowed`), sealed under the team's key until it ends. An instance
// keeps the tokens it minted in memory as well; these rows are what lets any instance revoke them at GitHub, and tell a
// token still handed from one cut off.
//
// - A token is recorded before it is handed: one that can't be (the installation unbound or suspended meanwhile, or
//   the database failing) is revoked at once and never handed. An installation token's record holds the
//   installation's row, so a cut that unbinds it waits for the record and cuts it, or the record waits for the cut
//   and finds the installation gone.
// - A cut (`cut`, row work in the caller's transaction) marks the tokens cut off: those of one installation (deleted,
//   suspended or losing repositories on GitHub), or every one, people's narrowed ones too (the App removed from the
//   team, ./tools.ts), or one person's narrowed ones (`cutPerson`: they disconnected, or left the team), or those
//   narrowed for one account (`cutAccount`: taken off the team while the App stays installed on it). A cut
//   token is never handed again (`stillHanded`), and a lead's computer holding it has it taken out at its holder's next
//   beat. ./cutoff.ts revokes each at GitHub and hands the orders' agents what they still may have.
// - A row goes once GitHub revoked its token, or once it ended.
import { createHash } from "node:crypto";
import type { RepoAccess } from "fleetd/shared/repo_access";
import { addJob, type Service, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { openText, type Sealing, sealText } from "./sealing.ts";

/** The job that revokes the team's cut tokens at GitHub (./cutoff.ts). */
export const REVOKE_JOB = "github.revoke";

/** A token's name in the rows and in a file on fleetd's computers: the first 12 hex of its SHA-256, no part of it. */
export const tokenKey = (token: string): string => createHash("sha256").update(token).digest("hex").slice(0, 12);

export const repoScope = (repos: readonly string[]): string => JSON.stringify([...new Set(repos.map((repo) => repo.toLowerCase()))].sort());

/**
 * What a token is recorded and kept under: its repos, and, for one that goes to a computer, what it may do there
 * (fleetd/shared/repo_access.ts). So a token for one kind of work is never handed on, reused or kept for
 * another, nor the service's own (no `access`) for any.
 */
export const handedScope = (repos: readonly string[], access?: RepoAccess): string => (access === undefined ? repoScope(repos) : `${repoScope(repos)} ${access}`);

export type HandedKind = "installation" | "scoped";

/**
 * Records `token` as handed out, sealed: an installation token only while its installation is bound to the team and
 * not suspended, a person's narrowed one (`person`, whose it is) only while the team has an installation (on
 * `account`, when it names one) and the person a connection not lapsed. False when it isn't (the caller revokes it and hands nothing); throws when the
 * database does.
 */
export async function record(
  sealing: Sealing,
  service: Service,
  team: string,
  t: { kind: HandedKind; installation?: number; person?: string; account?: string; source?: string; scope: string; token: string; expiresMs: number },
): Promise<boolean> {
  return service.db.transaction(team, async (tx) => {
    // Held until this commits: an unbind or suspension waits for it, and then cuts what it recorded.
    const bound =
      t.kind === "installation"
        ? await tx`select 1 from github_installations where installation_id = ${t.installation ?? 0} and not suspended for share`
        : t.account === undefined
          ? await tx`select 1 from github_installations where not suspended for share`
          : await tx`select 1 from github_installations where lower(account) = ${t.account.toLowerCase()} and not suspended for share`;
    if (bound.length === 0) return false;
    // Held too: a disconnect or removal waits for it, and then cuts what it recorded (`cutPerson`).
    if (t.person !== undefined && (await tx`select 1 from github_accounts where person_id = ${t.person} and data->>'lapsed' is distinct from 'true' for share`).length === 0) return false;
    const now = service.clock.now();
    // The team's ended ones go as new ones come: a revoke of one ended is nothing to GitHub.
    await tx`delete from github_handed_tokens where expires_ms < ${now}`;
    const sealed = await sealText(sealing, { tx, service }, t.token);
    await tx`insert into github_handed_tokens (token_key, kind, installation_id, person_id, account, source_key, repo_scope, sealed, expires_ms)
      values (${tokenKey(t.token)}, ${t.kind}, ${t.installation ?? null}, ${t.person ?? null}, ${t.account ?? null}, ${t.source === undefined ? null : tokenKey(t.source)}, ${t.scope}, ${sealed}, ${t.expiresMs})
      on conflict (team_id, token_key) do nothing`;
    return true;
  });
}

/**
 * A token narrowed from `person`'s whole token `source` (as it is now: one narrowed from a token their refresh ended
 * ended with it) for `account` and the same repos, not cut, and live past `afterMs`: the one that lasts longest, opened. What an order's
 * agents get when GitHub won't narrow one for them now. None when there is none, or it doesn't open.
 */
export async function reusable(
  sealing: Sealing,
  service: Service,
  team: string,
  t: { person: string; account: string; source: string; scope: string; afterMs: number },
): Promise<{ token: string; expiresMs: number } | undefined> {
  return service.db.transaction(team, async (tx) => {
    const rows = await tx<{ sealed: Uint8Array; expires_ms: string | number }[]>`select sealed, expires_ms from github_handed_tokens
      where kind = 'scoped' and person_id = ${t.person} and account = ${t.account} and source_key = ${tokenKey(t.source)}
        and repo_scope = ${t.scope} and cut_ms is null and expires_ms > ${t.afterMs}
      order by expires_ms desc limit 1`;
    const row = rows[0];
    if (!row) return undefined;
    const token = await openText(sealing, { tx, service }, row.sealed).catch(() => undefined);
    return token === undefined ? undefined : { token, expiresMs: Number(row.expires_ms) };
  });
}

/**
 * The token a checkout holds, by the fingerprint its node answered (`fingerprintOf`: the first 8 hex of what `tokenKey`
 * takes 12 of), opened, when it is still one to hold: recorded for the same repos, not cut, live at `atMs`, and the
 * App's own, or narrowed from `person`'s whole token `source` as it is now. Undefined when it isn't, or doesn't open.
 */
export async function handedAs(
  sealing: Sealing,
  at: { tx: Tx; service: Service },
  t: { fingerprint: string; person?: { id: string; source: string }; scope: string; atMs: number },
): Promise<{ token: string; expiresMs: number } | undefined> {
  const [row] = await at.tx<{ sealed: Uint8Array; expires_ms: string | number }[]>`select sealed, expires_ms from github_handed_tokens
    where left(token_key, 8) = ${t.fingerprint} and kind = ${t.person ? "scoped" : "installation"} and repo_scope = ${t.scope} and cut_ms is null and expires_ms >= ${t.atMs}
      and person_id is not distinct from ${t.person?.id ?? null} and source_key is not distinct from ${t.person ? tokenKey(t.person.source) : null}
    limit 1`;
  if (!row) return undefined;
  const token = await openText(sealing, at, row.sealed).catch(() => undefined);
  return token === undefined ? undefined : { token, expiresMs: Number(row.expires_ms) };
}

/** Of the tokens named by `keys` (`tokenKey`), those recorded and not cut. */
export async function stillHanded(tx: Tx, keys: readonly string[], scope?: string): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await tx<{ token_key: string }[]>`select token_key from github_handed_tokens where token_key = any(${tx.array([...keys], "text")}) and cut_ms is null
    and (${scope === undefined} or repo_scope = ${scope ?? null})`;
  return new Set(rows.map((r) => r.token_key));
}

/**
 * Cuts the team's handed tokens off: those of `installation`, or with none every one the team was handed, people's
 * narrowed ones too. Row work in the caller's transaction (an unbind's, a suspension's, the webhook's); the revoke
 * at GitHub is a job due once it commits. The number cut.
 */
export async function cut(tx: Tx, nowMs: number, installation?: number): Promise<number> {
  const rows =
    installation === undefined
      ? await tx`update github_handed_tokens set cut_ms = ${nowMs} where cut_ms is null returning token_key`
      : await tx`update github_handed_tokens set cut_ms = ${nowMs} where cut_ms is null and kind = 'installation' and installation_id = ${installation} returning token_key`;
  if (rows.length === 0) return 0;
  // The orders' agents that work as the App may hold one of these: handed theirs again at the next pass.
  await forEveryBot(tx, "GitHub's tokens are cut off for every bot's agents", async () => {
    await tx`update github_order_tokens set expires_ms = 0 where person_id is null`;
    await tx`update github_order_read_tokens set expires_ms = 0 where person_id is null`;
  });
  if ((await tx`select 1 from jobs where kind = ${REVOKE_JOB} and due_at <= now() limit 1`).length === 0) await addJob(tx, REVOKE_JOB, {});
  return rows.length;
}

/**
 * Cuts off the tokens narrowed from `person`'s for the orders' agents: they disconnected GitHub, or left the team.
 * Each is revoked at GitHub by itself (./cutoff.ts), never their whole grant, which would end the account's tokens in
 * every workspace that links it. Row work in the caller's transaction; the number cut.
 */
export async function cutPerson(tx: Tx, nowMs: number, person: string): Promise<number> {
  const rows = await tx`update github_handed_tokens set cut_ms = ${nowMs} where cut_ms is null and kind = 'scoped' and person_id = ${person} returning token_key`;
  if (rows.length > 0 && (await tx`select 1 from jobs where kind = ${REVOKE_JOB} and due_at <= now() limit 1`).length === 0) await addJob(tx, REVOKE_JOB, {});
  return rows.length;
}

/**
 * Cuts off the tokens narrowed from people's for `account`'s repositories: the account was taken off the team while
 * fleetd's App stays installed on it (./app.ts `keepRead`), so GitHub ends none of them by itself. The revoke job is
 * due either way: its sweep takes what the orders' agents hold for the account's repositories out of their checkouts
 * now. Row work in the caller's transaction; the number cut.
 */
export async function cutAccount(tx: Tx, nowMs: number, account: string): Promise<number> {
  const rows = await tx`update github_handed_tokens set cut_ms = ${nowMs} where cut_ms is null and kind = 'scoped' and lower(account) = ${account.toLowerCase()} returning token_key`;
  if ((await tx`select 1 from jobs where kind = ${REVOKE_JOB} and due_at <= now() limit 1`).length === 0) await addJob(tx, REVOKE_JOB, {});
  return rows.length;
}

/** The team's cut tokens not yet revoked nor ended, opened: what ./cutoff.ts revokes. One that doesn't open goes. */
export async function cutTokens(sealing: Sealing, service: Service, team: string): Promise<{ key: string; kind: HandedKind; token: string }[]> {
  return service.db.transaction(team, async (tx) => {
    const now = service.clock.now();
    await tx`delete from github_handed_tokens where expires_ms < ${now}`;
    const rows = await tx<{ token_key: string; kind: HandedKind; sealed: Uint8Array }[]>`select token_key, kind, sealed from github_handed_tokens where cut_ms is not null order by token_key`;
    const out: { key: string; kind: HandedKind; token: string }[] = [];
    for (const r of rows) {
      const token = await openText(sealing, { tx, service }, r.sealed).catch(() => undefined);
      if (token === undefined) await forget(tx, r.token_key);
      else out.push({ key: r.token_key, kind: r.kind, token });
    }
    return out;
  });
}

/** A cut token's row goes: GitHub revoked it. */
export async function forget(tx: Tx, key: string): Promise<void> {
  await tx`delete from github_handed_tokens where token_key = ${key} and cut_ms is not null`;
}
