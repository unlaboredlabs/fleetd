// What a bot's own computer alone holds of what its agents run with, carried to fleetd's computers (the hosted machine)
// while an agent of the bot runs there, and taken back once none does:
// - a variable saved before the vault kept bots' variables (`project_env`, never moved into the vault), and
// - a key typed in the app for one of its MCP servers, which the app sealed to that computer alone.
//
// The service never holds either value: the bot's computer seals them again, to the hosted machine's box key
// (`bot_secrets_reseal`, from nodes that say CAP_BOT_SECRETS_RESEAL), and the service hands the boxes on unchanged,
// as a save would (`project_env`, `mcp_secrets`), keeping only each fingerprint. A plain variable is the service's to
// send as it is. A variable is recorded in `vault_deliveries` under a target of its own (`carried:<computer>/<bot>`),
// a key in its server's row as any machine that holds it is (`sealedOn`). Run by each pass over the hosted machine
// (such an agent's launch, its next message, its end: ../mcp_servers/hosted.ts); run twice, it does nothing more. No
// value is logged, returned or kept.
import { createHash } from "node:crypto";
import type { EnvVarSet, McpServer } from "fleetd/contracts";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { BotSecretsReseal, BotSecretsResealed } from "fleetd/shared/sessions";
import { failure, type Service, together, type Tx } from "../area.ts";
import { machineBoxKey } from "../link/rows.ts";
import { CARRIED, carriedTarget, isVariable, KEY, keyId, on, type OnlyThere, onlyThere, REFUSED, reseals, typed } from "../machines/carried_rule.ts";
import { guests } from "../machines/guests.ts";
import { bots as allBots, every as everyServer, forBot, isOauthToken, type McpField, secretScope, serversIn, update, valuesOf } from "../mcp_servers/store.ts";
import { ExecutorError } from "fleetd/hub/executor/error";
import { fromExecutor } from "fleetd/hub/link/node_errors";
import { liveSince } from "../tasks/executor/store.ts";
import { nodeCall, sessionCall } from "./node.ts";
import { auditWrite } from "./store.ts";

export { CAP_BOT_SECRETS_RESEAL } from "../machines/carried_rule.ts";

const TARGET = CARRIED;
const target = (machineId: string, projectId: string) => carriedTarget({ machineId, projectId });

type Env = OnlyThere;
type Key = { s: McpServer; field: McpField; name: string; v: { sealedOn?: { machineId: string; fingerprint: string }[] } };
type Bot = {
  home: string;
  projectId: string;
  /** Whether its computer seals its variables and keys again for the hosted machine. */
  reseals: boolean;
  /** Its variables the hosted machine lacks as they are now. */
  env: Env[];
  /** Its MCP servers' typed keys the hosted machine lacks as they are now. */
  keys: Key[];
};
/** A bot's variables the hosted machine holds that it no longer gets. */
type Away = { home: string; projectId: string; names: string[] };

const printOf = (e: Env) => (e.kind === "secret" ? e.fingerprint : e.value === null ? null : fingerprintOf(e.value));

/** What each guest bot lacks on the hosted machine, and what the hosted machine holds of a bot no longer a guest. */
async function plan(tx: Tx): Promise<{ bots: Bot[]; away: Away[]; servers: McpServer[]; removed: string[] }> {
  const now = await guests(tx);
  // Every server in one read, and the bots' variables asked together: a launch there waits for this, whoever the guests are.
  const every = await everyServer(tx);
  const rows = await tx<{ target: string; item_id: string; fingerprint: string | null; error: string | null; at_ms: string }[]>`
    select target, item_id, fingerprint, error, at_ms from vault_deliveries where machine_id = ${RUNNER_ID} and target like ${`${TARGET}%`} order by target collate "C", item_id collate "C"`;
  // The bots' variables there; the workspace's servers' keys carried and what was refused are on record beside them.
  const held = rows.filter((d) => isVariable(d.item_id));
  const bots: Bot[] = [];
  const away: Away[] = [];
  const wanted = new Set<string>();
  // What a bot's computer refused to seal again, as it was then, since it last linked: not asked again until it links
  // again or it is saved again (../machines/carried_rule.ts `refusedThere`).
  const refusals = new Map(rows.filter((d) => d.item_id.startsWith(REFUSED)).map((d) => [`${d.target}\u0000${d.item_id.slice(REFUSED.length)}`, d]));
  for (const [home, projects] of now) {
    const can = await reseals(tx, home);
    const live = refusals.size > 0 ? await liveSince(tx, home) : undefined;
    const lacks = (t: string, id: string, print: string | null | undefined) => {
      const r = refusals.get(`${t}\u0000${id}`);
      return r !== undefined && live !== undefined && r.fingerprint === (print ?? null) && Number(r.at_ms) >= live.sinceMs;
    };
    const onlyHere = await together(...[...projects].map((projectId) => onlyThere(tx, { machineId: home, projectId })));
    for (const [i, projectId] of [...projects].entries()) {
      const r = { machineId: home, projectId };
      const t = target(home, projectId);
      const there = new Map(held.filter((d) => d.target === t && d.error === null).map((d) => [d.item_id, d.fingerprint]));
      const all = onlyHere[i] ?? [];
      const env = all.filter((e) => (e.kind === "plain" || can) && printOf(e) !== null && there.get(e.name) !== printOf(e) && !(e.kind === "secret" && lacks(t, e.name, e.fingerprint)));
      // One deleted on its computer, or saved in the vault since, goes too.
      const gone = held.filter((d) => d.target === t && !all.some((e) => e.name === d.item_id)).map((d) => d.item_id);
      if (gone.length > 0) away.push({ home, projectId, names: gone });
      const keys: Key[] = [];
      for (const s of serversIn(every, r)) {
        // A server of the workspace's limited to other bots isn't this one's: never asked for, as its computer can't
        // tell which bots it is limited to.
        if (!s.enabled || !forBot(s, r)) continue;
        wanted.add(s.scope.kind === "project" ? `${s.scope.machineId}/${s.scope.projectId}/${s.name}` : `/${s.name}`);
        if (!can || (s.scope.kind === "project" && s.scope.machineId === RUNNER_ID)) continue;
        for (const [field, v] of typed(s)) {
          const want = on(v.sealedOn, home);
          if (want !== undefined && on(v.sealedOn, RUNNER_ID) !== want && !lacks(t, `mcp/${keyId(s.name, field, v.name)}`, want)) keys.push({ s, field, name: v.name, v });
        }
      }
      if (env.length > 0 || keys.length > 0) bots.push({ home, projectId, reseals: can, env, keys });
    }
  }
  // What its computer refused stays on record past its agents there: the next one waits for it too, as it is.
  for (const t of new Set(held.map((d) => d.target))) {
    const [home = "", projectId = ""] = t.slice(TARGET.length).split("/");
    if (now.get(home)?.has(projectId)) continue;
    away.push({ home, projectId, names: held.filter((d) => d.target === t).map((d) => d.item_id) });
  }
  // A bot's servers whose typed keys the hosted machine holds while no agent there gets them: taken back.
  const servers: McpServer[] = [];
  for (const s of every) {
    if (s.scope.kind !== "project" || s.scope.machineId === RUNNER_ID || wanted.has(`${s.scope.machineId}/${s.scope.projectId}/${s.name}`)) continue;
    if (typed(s).some(([, v]) => on(v.sealedOn, RUNNER_ID) !== undefined)) servers.push(s);
  }
  // The workspace's, whose typed keys went there for a bot's agent, once none there gets them; but for a bot that
  // lives there, as it would hold them itself.
  const carried = new Set(rows.filter((d) => d.item_id.startsWith(KEY)).map((d) => d.item_id.slice(KEY.length).split("/")[0] ?? ""));
  const removed: string[] = [];
  if (carried.size > 0) {
    const living = (await allBots(tx)).filter((r) => r.machineId === RUNNER_ID);
    const workspace = new Map(every.filter((s) => s.scope.kind === "global").map((s) => [s.name, s]));
    for (const name of carried) {
      const s = workspace.get(name);
      if (wanted.has(`/${name}`) || (s && s.enabled && living.some((r) => forBot(s, r)))) continue;
      // One removed since: its keys there went with it (../mcp_servers/store.ts `queueForget`); its record goes too.
      if (s) servers.push(s);
      else removed.push(name);
    }
  }
  return { bots, away, servers, removed };
}

/** How long the bot's computer has to seal them again: a session call's read. */
const RESEAL_WAIT_MS = 15_000;

/** The id a reseal is logged under on the bot's computer: the bot and the box key it sealed to. */
const deliveryId = (projectId: string, to: string) => `reseal:${projectId}:${createHash("sha256").update(to).digest("hex").slice(0, 16)}`.slice(0, 128);

/** The node's answer (fleetd's shared/sessions `BotSecretsResealed`); none asked, nothing. */
type Resealed = Partial<BotSecretsResealed>;

/** The `deliver` audit row of what went to the hosted machine: its names, and the computer that sealed it; never a value. */
async function carriedAudit(tx: Tx, service: Service, b: Bot, kind: "env" | "mcp", names: string[]): Promise<void> {
  await auditWrite(tx, {
    atMs: service.clock.now(),
    itemId: "",
    action: "deliver",
    outcome: "ok",
    machineId: RUNNER_ID,
    projectId: b.projectId,
    data: { kind, names: [...names].sort(), host: RUNNER_ID, via: b.home },
  });
}

/** Brings one guest bot's variables and keys to the hosted machine, sealed again by its computer. */
async function bring(o: { service: Service; team: string }, to: string, b: Bot): Promise<void> {
  const { service, team } = o;
  const secret = b.env.filter((e) => e.kind === "secret");
  // Its computer can't seal them now (offline, or one it no longer has): its plain variables go all the same, and the
  // failure is said after them. An agent there waits for it meanwhile.
  let refused: unknown;
  let got: Resealed = {};
  if (b.reseals && (secret.length > 0 || b.keys.length > 0)) {
    const ask = (env: Env[], keys: Key[]) =>
      nodeCall(service, team, b.home, "read", {
        op: "bot_secrets_reseal",
        ...({
          projectId: b.projectId,
          to,
          deliveryId: deliveryId(b.projectId, to),
          ...(env.length > 0 ? { env: env.map((e) => e.name) } : {}),
          ...(keys.length > 0 ? { mcp: keys.map((k) => ({ scope: secretScope(k.s.scope), server: k.s.name, field: k.field, name: k.name })) } : {}),
        } satisfies BotSecretsReseal),
      }, RESEAL_WAIT_MS) as Promise<Resealed>;
    // Its node's own answer, not a link that dropped.
    const answered = (e: unknown) => e instanceof ExecutorError && e.cause === undefined;
    const items: { id: string; print: string | undefined; env: Env[]; keys: Key[] }[] = [
      ...secret.map((e) => ({ id: e.name, print: e.fingerprint ?? undefined, env: [e], keys: [] })),
      ...b.keys.map((k) => ({ id: `mcp/${keyId(k.s.name, k.field, k.name)}`, print: on(k.v.sealedOn, b.home), env: [], keys: [k] })),
    ];
    const lost: { id: string; print: string | undefined; why: string }[] = [];
    try {
      got = await ask(secret, b.keys);
    } catch (e) {
      refused = e;
      // It refuses the whole call for one it no longer has: asked one by one, the rest goes, and only what it lacks is
      // on record as refused, so its agents wait for that alone until it links again or it is saved again.
      if (answered(e) && items.length > 1) {
        got = { env: [], mcp: [] };
        for (const item of items) {
          const one = await ask(item.env, item.keys).catch((x: unknown) => {
            if (answered(x)) lost.push({ id: item.id, print: item.print, why: fromExecutor(x).message });
            return undefined;
          });
          got.env!.push(...(one?.env ?? []));
          got.mcp!.push(...(one?.mcp ?? []));
        }
      } else if (answered(e)) lost.push({ id: items[0]!.id, print: items[0]!.print, why: fromExecutor(e).message });
    }
    const t = target(b.home, b.projectId);
    const sealedIds = [...(got.env ?? []).map((e) => e.name), ...(got.mcp ?? []).map((m) => `mcp/${keyId(m.server, m.field, m.name)}`)];
    await service.db.transaction(team, async (tx) => {
      // What was sealed again is no longer refused; what it refused is on record by its fingerprint, never a value.
      for (const id of sealedIds) await tx`delete from vault_deliveries where machine_id = ${RUNNER_ID} and target = ${t} and item_id = ${REFUSED + id}`;
      for (const l of lost) {
        await tx`
          insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error)
          values (${REFUSED + l.id}, ${RUNNER_ID}, ${t}, 0, ${l.print ?? null}, ${service.clock.now()}, ${l.why.slice(0, 500)})
          on conflict (team_id, item_id, machine_id, target) do update set fingerprint = excluded.fingerprint, at_ms = excluded.at_ms, error = excluded.error`;
      }
    });
    if (lost.length === 0 && refused !== undefined && answered(refused)) refused = undefined;
  }
  const sealed = new Map((got.env ?? []).map((e) => [e.name, e]));
  const set = b.env.flatMap((e): EnvVarSet[] => {
    if (e.kind === "plain") return e.value === null ? [] : [{ kind: "plain", name: e.name, value: e.value }];
    const box = sealed.get(e.name);
    return box ? [{ kind: "secret", name: e.name, sealed: box.sealed }] : [];
  });
  if (set.length > 0) {
    const out = await sessionCall(o, RUNNER_ID, { op: "project_env", projectId: b.projectId, set, remove: [] });
    const prints = new Map(((out.secrets as { name: string; fingerprint: string }[] | undefined) ?? []).map((x) => [x.name, x.fingerprint]));
    await service.db.transaction(team, async (tx) => {
      await carriedAudit(tx, service, b, "env", set.map((v) => v.name));
      for (const e of b.env) {
        const fp = e.kind === "plain" ? printOf(e) : prints.get(e.name);
        if (fp === undefined || fp === null || !set.some((x) => x.name === e.name)) continue;
        await tx`
          insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error)
          values (${e.name}, ${RUNNER_ID}, ${target(b.home, b.projectId)}, 0, ${fp}, ${service.clock.now()}, null)
          on conflict (team_id, item_id, machine_id, target) do update set fingerprint = excluded.fingerprint, at_ms = excluded.at_ms, error = null`;
      }
    });
    console.info(`vault: ${set.length} variable(s) of ${b.projectId} carried from ${b.home} to ${RUNNER_ID}`);
  }
  for (const s of new Set(b.keys.map((k) => k.s))) {
    const boxes = (got.mcp ?? []).filter((m) => m.server === s.name && b.keys.some((k) => k.s === s && k.field === m.field && k.name === m.name));
    if (boxes.length === 0) continue;
    const resent = new Set(boxes.map((m) => `${m.field}\u0000${m.name}`));
    const keep = valuesOf(s)
      .filter(([f, v]) => v.kind !== "plain" && !resent.has(`${f}\u0000${v.name}`) && on(v.sealedOn, RUNNER_ID) !== undefined)
      .map(([field, v]) => ({ field, name: v.name }));
    const out = await sessionCall(o, RUNNER_ID, {
      op: "mcp_secrets",
      scope: secretScope(s.scope),
      server: s.name,
      set: boxes.map((m) => ({ field: m.field, name: m.name, sealed: m.sealed })),
      keep,
    });
    const prints = (out.secrets as { field: McpField; name: string; fingerprint: string }[] | undefined) ?? [];
    await service.db.transaction(team, async (tx) => {
      await carriedAudit(tx, service, b, "mcp", [s.name]);
      await update(tx, s.scope, s.name, (now) => {
        for (const [field, v] of typed(now)) {
          const fp = prints.find((p) => p.field === field && p.name === v.name)?.fingerprint;
          if (fp === undefined || !resent.has(`${field}\u0000${v.name}`)) continue;
          v.sealedOn = [...(v.sealedOn ?? []).filter((x) => x.machineId !== RUNNER_ID), { machineId: RUNNER_ID, fingerprint: fp }];
        }
      });
      // A key of the workspace's server, there for this bot's agent alone: on record, so it is taken back after.
      if (s.scope.kind !== "global") return;
      for (const p of prints) {
        if (!resent.has(`${p.field}\u0000${p.name}`)) continue;
        await tx`
          insert into vault_deliveries (item_id, machine_id, target, version, fingerprint, at_ms, error)
          values (${KEY + keyId(s.name, p.field, p.name)}, ${RUNNER_ID}, ${target(b.home, b.projectId)}, 0, ${p.fingerprint}, ${service.clock.now()}, null)
          on conflict (team_id, item_id, machine_id, target) do update set fingerprint = excluded.fingerprint, at_ms = excluded.at_ms, error = null`;
      }
    });
    console.info(`vault: ${boxes.length} key(s) of MCP server ${s.name} carried from ${b.home} to ${RUNNER_ID}`);
  }
  if (refused !== undefined) throw fromExecutor(refused);
}

/** Takes a bot's carried variables back off the hosted machine, but one the vault now delivers there under its name. */
async function takeBack(o: { service: Service; team: string }, a: Away): Promise<void> {
  const { service, team } = o;
  const t = target(a.home, a.projectId);
  const remove = await service.db.transaction(team, async (tx) => {
    const vaults = await tx<{ name: string }[]>`
      select v.env_name as name from vault_deliveries d join vault_items v on v.item_id = d.item_id
        where d.machine_id = ${RUNNER_ID} and d.target = ${`project:${a.projectId}`}`;
    const theirs = new Set(vaults.map((x) => x.name));
    return a.names.filter((n) => !theirs.has(n));
  });
  if (remove.length > 0) await sessionCall(o, RUNNER_ID, { op: "project_env", projectId: a.projectId, set: [], remove });
  await service.db.transaction(team, async (tx) => {
    for (const name of a.names) await tx`delete from vault_deliveries where machine_id = ${RUNNER_ID} and target = ${t} and item_id = ${name}`;
  });
  console.info(`vault: ${remove.length} variable(s) of ${a.projectId} taken back from ${RUNNER_ID}`);
}

/** Takes a bot's server's typed keys back off the hosted machine, keeping its other secrets there. */
async function keysBack(o: { service: Service; team: string }, s: McpServer): Promise<void> {
  const keep = valuesOf(s)
    .filter(([f, v]) => v.kind !== "plain" && !(v.kind === "secret" && !isOauthToken(s, f, v)) && on(v.sealedOn, RUNNER_ID) !== undefined)
    .map(([field, v]) => ({ field, name: v.name }));
  await sessionCall(o, RUNNER_ID, { op: "mcp_secrets", scope: secretScope(s.scope), server: s.name, set: [], keep });
  await o.service.db.transaction(o.team, async (tx) => {
    await update(tx, s.scope, s.name, (now) => {
      for (const [, v] of typed(now)) if (v.sealedOn) v.sealedOn = v.sealedOn.filter((x) => x.machineId !== RUNNER_ID);
    });
    if (s.scope.kind === "global") await forgetCarried(tx, s.name);
  });
  console.info(`vault: keys of MCP server ${s.name} taken back from ${RUNNER_ID}`);
}

/** The record of a workspace server's keys carried to the hosted machine, for any bot. */
async function forgetCarried(tx: Tx, server: string): Promise<void> {
  await tx`delete from vault_deliveries where machine_id = ${RUNNER_ID} and target like ${`${TARGET}%`} and starts_with(item_id, ${`${KEY}${server}/`})`;
}

/**
 * Brings each guest bot's variables and typed MCP keys that only its computer holds to the hosted machine, and takes
 * them back from a bot that is no guest any more. A bot that fails is logged and tried again by the next pass.
 */
export async function carry(service: Service, team: string): Promise<void> {
  const o = { service, team };
  const [{ bots, away, servers, removed }, to] = await service.db.transaction(team, async (tx) => [await plan(tx), await machineBoxKey(tx, RUNNER_ID)] as const);
  for (const b of bots) {
    if (!to) break;
    await bring(o, to, b).catch((e) => console.warn(`vault: ${b.projectId}'s own variables and keys not carried from ${b.home} to ${RUNNER_ID}: ${failure(e)}`));
  }
  for (const a of away) await takeBack(o, a).catch((e) => console.warn(`vault: ${a.projectId}'s carried variables not taken back from ${RUNNER_ID}: ${failure(e)}`));
  for (const s of servers) await keysBack(o, s).catch((e) => console.warn(`vault: keys of MCP server ${s.name} not taken back from ${RUNNER_ID}: ${failure(e)}`));
  if (removed.length > 0) await service.db.transaction(team, async (tx) => { for (const name of removed) await forgetCarried(tx, name); });
}
