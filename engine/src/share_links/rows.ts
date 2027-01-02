// A workspace's share links as rows (`share_links`), the hub's registry
// (hub/share_links/store.ts) as this service keeps it, column for column: each link by its random name, where it goes,
// who made it, until when, and the secret its cookies are signed with. The name is the team's in share_link_names
// too, written and deleted with the link in the team's transaction, since a request on the preview domain names the
// link and no team.
import { createHash, randomBytes } from "node:crypto";
import type { Clock } from "fleetd/shared/clock";
import { isoMs } from "fleetd/hub/store/time";
import { newLinkSecret, previewUrl } from "fleetd/hub/share_links/rules";
import type { ProjectRef, ThreadRef } from "fleetd/contracts";
import type { Service, Tx } from "../area.ts";
import { type Actor, audit } from "../audit/record.ts";
import { forEveryBot } from "../hidden.ts";

/** Who made a link, as the hub's ShareLink says it (an AuditActor). */
export type MadeBy = { kind: "person" | "agent"; name: string; personId?: string };

export type LinkRow = {
  name: string;
  machineId: string;
  port: number;
  label?: string;
  /** On fleetd's computers, which session's computer: the link's machine and this. */
  threadRef?: ThreadRef;
  projectRef?: ProjectRef;
  createdBy: MadeBy;
  createdMs: number;
  expiresMs: number;
  revokedMs?: number;
  /** The shell command that serves the port, and the folder it runs in: an agent's share_port that named one. */
  command?: string;
  cwd?: string;
  /** What its cookies are signed with. */
  secret: string;
};

type Raw = {
  name: string;
  machine_id: string;
  port: string;
  label: string | null;
  secret: string;
  actor_kind: string;
  actor_name: string;
  person_id: string | null;
  project_id: string | null;
  thread_id: string | null;
  created_ms: string;
  expires_ms: string;
  revoked_ms: string | null;
  command: string | null;
  cwd: string | null;
};

const row = (r: Raw): LinkRow => ({
  name: r.name,
  machineId: r.machine_id,
  port: Number(r.port),
  ...(r.label === null ? {} : { label: r.label }),
  ...(r.thread_id === null ? {} : { threadRef: { machineId: r.machine_id, threadId: r.thread_id } }),
  ...(r.project_id === null ? {} : { projectRef: { machineId: r.machine_id, projectId: r.project_id } }),
  createdBy: { kind: r.actor_kind === "person" ? "person" : "agent", name: r.actor_name, ...(r.person_id === null ? {} : { personId: r.person_id }) },
  createdMs: Number(r.created_ms),
  expiresMs: Number(r.expires_ms),
  ...(r.revoked_ms === null ? {} : { revokedMs: Number(r.revoked_ms) }),
  ...(r.command === null ? {} : { command: r.command }),
  ...(r.cwd === null ? {} : { cwd: r.cwd }),
  secret: r.secret,
});

/** Whether a link opens at `now`: not revoked, not run out. */
export const opens = (l: LinkRow, now: number) => l.revokedMs === undefined && l.expiresMs > now;

/** The link as the apps and agents read it (the hub's ShareLink), its address under `origin` (./host.ts previewOrigin). */
export function shown(origin: string, l: LinkRow) {
  return {
    name: l.name,
    url: previewUrl(origin, l.name),
    machineId: l.machineId,
    port: l.port,
    ...(l.label === undefined ? {} : { label: l.label }),
    createdBy: l.createdBy,
    createdAt: isoMs(l.createdMs),
    expiresAt: isoMs(l.expiresMs),
    ...(l.threadRef ? { threadRef: l.threadRef } : {}),
    ...(l.projectRef ? { projectRef: l.projectRef } : {}),
  };
}

export async function link(tx: Tx, name: string): Promise<LinkRow | undefined> {
  const [r] = await tx<Raw[]>`select name, machine_id, port, label, secret, actor_kind, actor_name, person_id, project_id, thread_id, created_ms, expires_ms, revoked_ms, command, cwd from share_links where name = ${name}`;
  return r && row(r);
}

/**
 * The links that open now, newest first.
 * Only what the asker sees: links are listed to those who see their bot; `openCount` counts them all.
 */
export async function openLinks(tx: Tx, now: number): Promise<LinkRow[]> {
  const rows = await tx<Raw[]>`select name, machine_id, port, label, secret, actor_kind, actor_name, person_id, project_id, thread_id, created_ms, expires_ms, revoked_ms, command, cwd from share_links where revoked_ms is null and expires_ms > ${now} order by created_ms desc`;
  return rows.map(row);
}

/** How many links open now, whichever bots': the workspace's limit counts them all. */
export async function openCount(tx: Tx, now: number): Promise<number> {
  const [row] = await forEveryBot(tx, "the links a workspace holds are every bot's", () => tx<{ n: number }[]>`select count(*)::int as n from share_links where revoked_ms is null and expires_ms > ${now}`.execute());
  return row!.n;
}

/** A new link (its secret made here), its name kept in share_link_names; and the team's links over a day past their
 * end swept. */
export async function insert(tx: Tx, l: Omit<LinkRow, "secret">): Promise<LinkRow> {
  const made = { ...l, secret: newLinkSecret() };
  const past = tx`coalesce(revoked_ms, expires_ms) < ${l.createdMs - 24 * 60 * 60_000}`;
  await forEveryBot(tx, "a link past its end goes, whichever bot made it", async () => {
    // What hangs on a link goes before it: its row is found by the link's.
    await tx`delete from share_link_keeps where name in (select name from share_links where ${past})`;
    const gone = await tx<{ name: string }[]>`delete from share_links where ${past} returning name`;
    if (gone.length) await tx`delete from share_link_names where name in ${tx(gone.map((g) => g.name))}`;
  });
  await tx`insert into share_link_names (name) values (${l.name})`;
  await tx`insert into share_links (name, machine_id, port, label, secret, actor_kind, actor_name, person_id, project_id, thread_id, created_ms, expires_ms, command, cwd)
    values (${l.name}, ${l.machineId}, ${l.port}, ${l.label ?? null}, ${made.secret}, ${l.createdBy.kind}, ${l.createdBy.name}, ${l.createdBy.personId ?? null},
      ${l.projectRef?.projectId ?? null}, ${l.threadRef?.threadId ?? null}, ${l.createdMs}, ${l.expiresMs}, ${l.command ?? null}, ${l.cwd ?? null})`;
  return made;
}

/** The link's new end, and its new label when one is given. */
export async function setExpiry(tx: Tx, name: string, expiresMs: number, label?: string): Promise<void> {
  await tx`update share_links set expires_ms = ${expiresMs}, label = coalesce(${label ?? null}, label) where name = ${name}`;
}

/** The command that starts the link's server, and its folder: an agent's share_port again may name a new one. */
export async function setCommand(tx: Tx, name: string, command: string, cwd: string | undefined): Promise<void> {
  await tx`update share_links set command = ${command}, cwd = coalesce(${cwd ?? null}, cwd) where name = ${name}`;
}

/** Where the folder a link's command runs in turned out to be, once its machine said. */
export async function setCwd(tx: Tx, name: string, cwd: string): Promise<void> {
  await tx`update share_links set cwd = ${cwd} where name = ${name} and cwd is null`;
}

export async function revoke(tx: Tx, name: string, now: number): Promise<boolean> {
  const done = await tx`update share_links set revoked_ms = ${now} where name = ${name} and revoked_ms is null returning 1`;
  await tx`delete from share_link_codes where name = ${name}`;
  return done.length > 0;
}

/** Whether the admin switch lets links open: on unless `enabled` is '0', as the hub keeps it. */
export async function enabled(tx: Tx): Promise<boolean> {
  const [r] = await tx<{ value: string }[]>`select value from share_link_settings where key = 'enabled'`;
  return r?.value !== "0";
}

export async function setEnabled(tx: Tx, on: boolean): Promise<void> {
  await tx`insert into share_link_settings (key, value) values ('enabled', ${on ? "1" : "0"}) on conflict (team_id, key) do update set value = excluded.value`;
}

/** Which team a link's name is, across teams. */
export async function teamOf(service: Service, name: string): Promise<string | undefined> {
  const [r] = await service.db.sql<{ team_id: string }[]>`select team_id from share_link_names where name = ${name}`;
  return r?.team_id;
}

/** Whether the person is in the workspace now. */
export async function member(tx: Tx, personId: string): Promise<boolean> {
  const [r] = await tx`select 1 from people where person_id = ${personId} and removed_ms is null`;
  return r !== undefined;
}

// ── One-time codes ───────────────────────────────────────────────────────────────────────────────────────────────

/** How long a code signs a browser in to its link. */
export const CODE_MS = 60_000;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A code that signs the person's browser in to the link once, within CODE_MS, then goes to `to`. */
export async function mintCode(tx: Tx, clock: Clock, name: string, personId: string, to: string): Promise<string> {
  const code = randomBytes(24).toString("base64url");
  await forEveryBot(tx, "a code past its end goes, whichever bot's link it opens", () => tx`delete from share_link_codes where expires_ms < ${clock.now()}`.execute());
  await tx`insert into share_link_codes (code_hash, name, person_id, to_path, expires_ms) values (${sha256(code)}, ${name}, ${personId}, ${to}, ${clock.now() + CODE_MS})`;
  return code;
}

/** The code's person and path, once: undefined for one used, run out, or of another link. */
export async function redeem(tx: Tx, clock: Clock, name: string, code: string): Promise<{ personId: string; to: string } | undefined> {
  const [r] = await tx<{ person_id: string; to_path: string; expires_ms: string }[]>`
    delete from share_link_codes where code_hash = ${sha256(code)} and name = ${name} returning person_id, to_path, expires_ms`;
  if (!r || Number(r.expires_ms) <= clock.now()) return undefined;
  return { personId: r.person_id, to: r.to_path };
}

// ── The audit log ────────────────────────────────────────────────────────────────────────────────────────────────

export type Said = "create" | "open" | "renew" | "revoke";

/** The link's line (share_link.<what>), `summary` as a person reads it: its name, machine, port and end as data, never
 * a path or a cookie. */
export async function said(tx: Tx, clock: Clock, what: Said, l: LinkRow, actor: Actor, summary: string): Promise<void> {
  await audit(tx, clock, {
    kind: `share_link.${what}`,
    actor,
    ...(l.projectRef ? { bot: l.projectRef } : {}),
    target: l.name,
    summary,
    data: { machine: l.machineId, port: l.port, expiresAt: isoMs(l.expiresMs) },
  });
}
