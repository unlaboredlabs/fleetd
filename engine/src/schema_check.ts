// What keeps teams apart, as checks on the live schema: every table carries team_id, row security is on and
// forced under the one policy, every key and every index starts with the team, team_id references teams ON DELETE
// CASCADE (deleting a team deletes its row, and that reaches every row of the team), and the service's role can't
// get around any of it.
// test/schema.test.ts runs it and breaks each rule in turn; an instance runs the role's part at start.
//
// The lists here name what the shared tables may do beyond those rules. A table of a private part is in lists of
// its own, joined to these for the check: one in neither is held to every rule.
import type { SQL } from "bun";
import { policyOf, RULES, type RowRule, samePolicy } from "./row_rules.ts";

/** The tables that belong to no team, and what the service may do to each. */
const GLOBAL: Record<string, readonly string[]> = {
  // INSERT: a person's first sign-in makes their team. DELETE: a team is deleted, and its rows go with it.
  teams: ["SELECT", "INSERT", "DELETE"],
  schema_migrations: ["SELECT"],
  // The phone app's error reports counted by the update they ran, across teams: an update's id, a time and two counts,
  // never a message, a stack or a team.
  app_error_totals: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  // Which accounts those counts already hold, each as a SHA-256 beside the update's id.
  app_error_accounts: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  instances: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  // The serial of the newest rollout of fleetd's the instances have read, one row: a number and a time.
  rollout_read: ["SELECT", "INSERT", "UPDATE"],
  // Which teams a move is loading into, and whether it stopped: ids, a time and a flag.
  transfer_moving: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  // Until when each team is awake (src/awake.ts): ids and a time.
  team_awake: ["SELECT", "INSERT", "UPDATE"],
  // Which teams bound an installation of fleetd's GitHub App, for its webhook, which names no team: ids only.
  github_install_teams: ["SELECT", "INSERT", "DELETE"],
  // Which team bound an installation of fleetd's app on GitCafe or Origin, for their webhooks, which name no team: ids
  // only.
  host_install_teams: ["SELECT", "INSERT", "DELETE"],
  // What those hosts sent that was signed and fresh, each id once for 24 hours, and the one-time ids of Origin's
  // installation receipts: ids, an event's kind and time, and the id of the account the host says acted.
  host_deliveries: ["SELECT", "INSERT", "DELETE"],
  // The command line's sign-ins waiting for a person in the browser (src/login): hashes of its two secrets, the code
  // both sides show, the computer's name, an address bucket, ids and times.
  cli_logins: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  // Which team a share link's name is, for a request on the preview domain, which names no team: a name and an id.
  share_link_names: ["SELECT", "INSERT", "DELETE"],
};
/**
 * The tables of GLOBAL that row security guards too: rows of no team that no team's transaction may read, or only its
 * own of. Each has the one policy here, as Postgres prints it back; the service's role is bound by it (only an owner
 * passes one that isn't forced).
 */
const GUARDED: Record<string, { using: string; check: string }> = {};
/**
 * The indexes that don't start with team_id, each with why. An index that starts elsewhere serves a read across
 * teams, and a team's read through it walks every team's entries: none is added without its reason here.
 */
const ACROSS_TEAMS: Record<string, string> = {
  connections_by_instance: "a dead instance's connections, every team's, go with its row",
  chat_find_words_gin: "a GIN can't start with the team: each message's words carry its chat's token, team included, which every search ANDs in",
  doc_find_words_gin: "a GIN can't start with the team: each report's and file's words carry its team's token, which every search ANDs in",
  jobs_due_across: "the jobs loop's look for the teams with a due job, every instance's every second, reads the due jobs alone, not each team in turn",
};
/**
 * The team tables whose row security is enabled and not forced, each with the functions that read it as its owner and
 * why. The service's role is bound by the policy on them as on every table (only an owner passes a policy that isn't
 * forced); each function is SECURITY DEFINER, plain SQL with a fixed search_path, executable by the service's role
 * alone, owned by another role, and takes the team from the setting the policy reads. None is added without its
 * reason here.
 */
const OWNER_READS: Record<string, { functions: readonly string[]; why: string }> = {
  chat_find_words: {
    functions: ["fleetd_chat_find", "fleetd_chat_find_count", "fleetd_chat_find_across"],
    why: "Postgres uses no index for a tsvector match (not leakproof) under a policy that applies: a chat's search reads the GIN as the owner",
  },
  doc_find_words: {
    functions: ["fleetd_doc_find", "fleetd_doc_find_best"],
    why: "Postgres uses no index for a tsvector match (not leakproof) under a policy that applies: the search of reports and files reads the GIN as the owner",
  },
};
/**
 * The functions that look across teams as the tables' owner, each with the team tables it reads, whose row security
 * is then enabled and not forced, and why. Each is SECURITY DEFINER, plain SQL with a fixed search_path, executable by the
 * service's role alone, owned by another role, and answers team ids alone (SETOF uuid): whether a team has such a
 * row, never what the row holds. None is added without its reason here.
 */
const OWNER_LOOKS: Record<string, { tables: readonly string[]; why: string }> = {
  fleetd_due_teams: { tables: ["jobs"], why: "the jobs loop's look, once a second on every instance: one index scan of the due jobs, not one probe per team" },
};

/** What some tables, indexes and functions may do beyond the rules, each list as its own above says. */
export type Lists = {
  global: typeof GLOBAL;
  guarded: typeof GUARDED;
  acrossTeams: typeof ACROSS_TEAMS;
  ownerReads: typeof OWNER_READS;
  ownerLooks: typeof OWNER_LOOKS;
  /** What each team table's rows are about, and so its one policy (./row_rules.ts). */
  rules: Record<string, RowRule>;
};

/** The shared tables' lists. */
export const SHARED: Lists = { global: GLOBAL, guarded: GUARDED, acrossTeams: ACROSS_TEAMS, ownerReads: OWNER_READS, ownerLooks: OWNER_LOOKS, rules: RULES };

/** `lists` and a private part's `more`. A name in both throws, so neither can loosen what the other says of it. */
export function joined(lists: Lists, more: Partial<Lists>): Lists {
  const both = <T>(one: Record<string, T>, other: Record<string, T> = {}): Record<string, T> => {
    for (const name in other) if (name in one) throw new Error(`${name} is in two lists of the schema check`);
    return { ...one, ...other };
  };
  return {
    global: both(lists.global, more.global),
    guarded: both(lists.guarded, more.guarded),
    acrossTeams: both(lists.acrossTeams, more.acrossTeams),
    ownerReads: both(lists.ownerReads, more.ownerReads),
    ownerLooks: both(lists.ownerLooks, more.ownerLooks),
    rules: both(lists.rules, more.rules),
  };
}

const TEAM_SETTING = "(nullif(current_setting('fleetd.team', true), ''))::uuid";
const ROWS = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const PRIVILEGES = [...ROWS, "TRUNCATE", "REFERENCES", "TRIGGER"];

type TableRow = {
  name: string;
  team: string | null;
  cascades: boolean;
  enabled: boolean;
  forced: boolean;
  policies: { name: string; permissive: boolean; cmd: string; everyone: boolean; using: string | null; check: string | null }[];
  indexes: { name: string; primary: boolean; unique: boolean; first: string | null }[];
  privileges: string[];
};

/**
 * How the role could get around row security; empty when it can't. It must be a plain login: no power of its own,
 * no table of its own, and a member of no other role, since the role that migrates has all three.
 */
export async function roleProblems(sql: SQL, role: string): Promise<string[]> {
  const [own] = await sql<{ super: boolean; bypass: boolean; roles: boolean; replication: boolean; create: boolean }[]>`
    select rolsuper as super, rolbypassrls as bypass, rolcreaterole as roles, rolreplication as replication,
      has_schema_privilege(oid, 'public', 'CREATE') as create
    from pg_roles where rolname = ${role}`;
  if (!own) return [`${role}: no such role`];
  const groups = await sql<{ name: string }[]>`
    select g.rolname as name from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles r on r.oid = m.member
    where r.rolname = ${role} order by g.rolname`;
  const owned = await sql<{ name: string }[]>`
    select c.relname as name from pg_class c join pg_roles r on r.oid = c.relowner
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') and r.rolname = ${role}
    order by c.relname`;
  return [
    ...(own.super ? [`${role} is a superuser`] : []),
    ...(own.bypass ? [`${role} can bypass row security`] : []),
    ...(own.roles ? [`${role} can create roles`] : []),
    ...(own.replication ? [`${role} can replicate, which reads every team's rows`] : []),
    ...groups.map((g) => `${role} is a member of ${g.name}`),
    ...owned.map((t) => `${role} owns ${t.name}: an owner can drop its row security`),
    ...(own.create ? [`${role} can create in the schema`] : []),
  ];
}

/** Every way the schema fails to keep teams apart, but for what `lists` allow; empty when it does. */
export async function schemaProblems(sql: SQL, role: string, lists: Lists): Promise<string[]> {
  const problems = await roleProblems(sql, role);
  if (problems[0]?.endsWith("no such role")) return problems;
  /** The team tables an owner's look reads. */
  const looked = new Set(Object.values(lists.ownerLooks).flatMap((l) => l.tables));
  const tables = await sql<TableRow[]>`
    select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
      (select format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end
         from pg_attribute a where a.attrelid = c.oid and a.attname = 'team_id' and not a.attisdropped) as team,
      exists (select 1 from pg_constraint k join pg_attribute a on a.attrelid = c.oid and a.attname = 'team_id'
         where k.conrelid = c.oid and k.contype = 'f' and k.confrelid = 'teams'::regclass and k.confdeltype = 'c' and k.conkey = array[a.attnum]) as cascades,
      coalesce((select json_agg(json_build_object('name', p.polname, 'permissive', p.polpermissive, 'cmd', p.polcmd,
           'everyone', p.polroles = '{0}', 'using', pg_get_expr(p.polqual, p.polrelid), 'check', pg_get_expr(p.polwithcheck, p.polrelid)))
         from pg_policy p where p.polrelid = c.oid), '[]') as policies,
      coalesce((select json_agg(json_build_object('name', i.indexrelid::regclass::text, 'primary', i.indisprimary, 'unique', i.indisunique,
           'first', (select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum = i.indkey[0])) order by i.indexrelid::regclass::text)
         from pg_index i where i.indrelid = c.oid), '[]') as indexes,
      array(select p from unnest(string_to_array(${PRIVILEGES.join(",")}, ',')) p where has_table_privilege(${role}, c.oid, p)) as privileges
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by c.relname`;
  for (const t of tables) {
    const say = (problem: string) => problems.push(`${t.name}: ${problem}`);
    const allowed = lists.global[t.name];
    if (allowed) {
      for (const p of t.privileges) if (!allowed.includes(p)) say(`${role} has ${p} on a table of no team`);
      const guard = lists.guarded[t.name];
      if (guard) {
        if (!t.enabled) say("row security is off");
        const [p] = t.policies;
        if (t.policies.length !== 1 || !p?.permissive || p.cmd !== "*" || !p.everyone || p.using !== guard.using || p.check !== guard.check) say("its policy isn't the one named for it");
      }
      continue;
    }
    if (t.team === null) say("no team_id");
    else if (t.team !== "uuid not null") say(`team_id is ${t.team}, not uuid not null`);
    if (t.team !== null && !t.cascades) say("team_id doesn't reference teams ON DELETE CASCADE: deleting the team would leave its rows");
    if (!t.enabled) say("row security is off");
    if (!t.forced && !(t.name in lists.ownerReads) && !looked.has(t.name)) say("row security isn't forced");
    if (t.policies.length === 0) say("no policy");
    // Permissive policies are ORed: one more can only open the table further.
    if (t.policies.length > 1) say(`${t.policies.length} policies, not the one`);
    const rule = lists.rules[t.name];
    if (!rule) say("is in no class of src/row_rules.ts: say there which bot its rows are about, or why they are about none");
    const policy = rule && policyOf(t.name, rule);
    for (const p of t.policies) {
      if (!p.permissive || p.cmd !== "*" || !p.everyone || (policy && !(samePolicy(p.using, policy) && samePolicy(p.check, policy)))) {
        say(`policy ${p.name} isn't ${rule?.class === "team" ? "the team's" : `its class's, USING and WITH CHECK ${policy}`}`);
      }
    }
    if (!t.indexes.some((i) => i.primary)) say("no primary key");
    // An index on an expression has no first column, and fails here too.
    for (const i of t.indexes) {
      if (i.first !== "team_id" && !(i.name in lists.acrossTeams)) say(`${i.primary ? "the primary key" : `${i.unique ? "unique index" : "index"} ${i.name}`} doesn't start with team_id`);
    }
    for (const p of PRIVILEGES) {
      if (t.privileges.includes(p) !== ROWS.includes(p)) say(ROWS.includes(p) ? `${role} lacks ${p}` : `${role} has ${p}`);
    }
  }
  // A view reads as its owner unless it is made to read as its caller (security_invoker), and a materialized view
  // and a SECURITY DEFINER function always run as their owner: those pass row security by.
  const views = await sql<{ name: string }[]>`
    select relname as name from pg_class where relnamespace = 'public'::regnamespace
      and (relkind = 'm' or (relkind = 'v' and not 'security_invoker=true' = any(coalesce(reloptions, '{}'))))
    order by relname`;
  const definers = await sql<{ name: string; language: string; config: string[] | null; body: string; anyone: boolean; owner: string; ids: boolean }[]>`
    select p.proname as name, l.lanname as language, p.proconfig as config, p.prosrc as body, r.rolname as owner,
      p.proretset and p.prorettype = 'uuid'::regtype as ids,
      exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as anyone
    from pg_proc p join pg_language l on l.oid = p.prolang join pg_roles r on r.oid = p.proowner
    where p.pronamespace = 'public'::regnamespace and p.prosecdef order by p.proname`;
  const reads = (name: string) => Object.entries(lists.ownerReads).find(([, r]) => r.functions.includes(name))?.[0];
  for (const f of definers) {
    const look = lists.ownerLooks[f.name];
    const reader = reads(f.name);
    const tables = reader !== undefined ? [reader] : look?.tables;
    const say = (problem: string) => problems.push(`${f.name}(): ${problem}`);
    if (tables === undefined) {
      say("SECURITY DEFINER runs as its owner, past row security");
      continue;
    }
    if (f.language !== "sql") say(`is ${f.language}, not plain SQL`);
    if (!(f.config ?? []).some((c) => c.startsWith("search_path="))) say("has no fixed search_path");
    if (f.anyone) say("is executable by PUBLIC");
    if (f.owner === role) say(`is owned by ${role}`);
    if (look) {
      if (!f.ids) say("answers more than team ids");
    } else if (!f.body.includes(`team_id = ${TEAM_SETTING}`)) say("doesn't take the team from fleetd.team");
    else if (lists.rules[tables[0]!]?.class !== "team" && !f.body.includes("(select fleetd_none_hidden()) or ((select current_setting('fleetd.hidden')::jsonb) ? ")) say("doesn't leave out the bots in fleetd.hidden");
    for (const table of tables) if (!f.body.includes(table)) say(`doesn't read ${table}`);
  }
  for (const [table, r] of Object.entries(lists.ownerReads)) {
    for (const name of r.functions) if (!definers.some((f) => f.name === name)) problems.push(`${table}: its reader ${name}() is gone`);
  }
  for (const [name, l] of Object.entries(lists.ownerLooks)) {
    if (!definers.some((f) => f.name === name)) problems.push(`${l.tables.join(", ")}: its look ${name}() is gone`);
  }
  const names = new Set(tables.map((t) => t.name));
  for (const table in lists.rules) if (!names.has(table)) problems.push(`${table}: has a class in src/row_rules.ts and isn't there`);
  return [...problems, ...views.map((v) => `${v.name}: a view reads as its owner, past row security`)];
}
