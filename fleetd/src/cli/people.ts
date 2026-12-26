// `fleetd invite` and `fleetd people`: the hub's people. On the hub machine, like `hub key`, they open the hub home's
// database directly, so the hub need not be running. `fleetd people` also works from any computer, through the
// workspace `--workspace` and `--key-file` name or this computer's `fleetd login`, as the other workspace commands do.
import { appWords } from "../hub/app_builds/tools.ts";
import type { AppBuild } from "../shared/contracts.ts";
import { systemClock } from "../shared/clock.ts";
import { ArgError, parse, type Parsed } from "./args.ts";
import { resolveHome } from "./common.ts";
import { localWorkspace, signedInKey } from "./login.ts";
import { localHubUrls, loopbackOnlyFix } from "./pair.ts";
import { deepLink, phoneUrl } from "../hub/pair/urls.ts";
import { type CliResult, err, ok } from "./result.ts";
import {
  announcePeople,
  cleanName,
  createInvite,
  createPerson,
  ensureOwner,
  getPerson,
  type HubRole,
  listKeys,
  listPeople,
  openHub,
  openInvites,
  openWorkspace,
  otherOwners,
  removePerson,
  revokeInvite,
  setPersonRole,
  writable,
} from "./store.ts";
import { hubFlags } from "./status.ts";
import { PEOPLE_USAGE } from "./usages.ts";
export { PEOPLE_USAGE };

type Db = ReturnType<typeof openHub>;
const fail = (message: string) => err(1, `fleetd: ${message}\n`);
const usage = (message: string) => err(2, `fleetd: ${message}\n\nusage:\n${PEOPLE_USAGE}`);
const parseHubRole = (t: string): HubRole | undefined => (t === "owner" || t === "admin" || t === "member" ? t : undefined);

/** The hub's database with its owner made, for `home`. Throws the message. */
function open(home?: string): { db: Db; home: string } {
  const dir = resolveHome(home);
  const db = openWorkspace(dir);
  ensureOwner(db);
  return { db, home: dir };
}

/** Runs `fn` on the hub, its throw as `fleetd: <message>` exit 1. */
function withHub(home: string | undefined, fn: (o: { db: Db; home: string }) => string): CliResult {
  let o;
  try {
    o = open(home);
  } catch (error) {
    return fail((error as Error).message);
  }
  try {
    return ok(fn(o));
  } catch (error) {
    return fail((error as Error).message);
  } finally {
    o.db.conn.close();
  }
}

function parsed(argv: string[], options: Record<string, "str">): Parsed | CliResult {
  const v = parse(argv, { options, positionals: true });
  return v instanceof ArgError ? usage(v.message) : v;
}

export function inviteCommand(argv: string[], home?: string): CliResult {
  const v = parsed(argv, { name: "str", role: "str", person: "str" });
  if (!(v instanceof Object && "positionals" in v)) return v;
  const p = v.positionals;
  if (p.length === 0) return withHub(home, (o) => invite(v, o));
  if (p.length === 1 && p[0] === "list") return withHub(home, (o) => listInvites(o.db));
  if (p.length === 2 && p[0] === "revoke") return withHub(home, (o) => revoke(o.db, p[1]!));
  return usage("expected invite, invite list or invite revoke <inviteId>");
}

function invite(v: Parsed, o: { db: Db; home: string }): string {
  let person;
  const id = v.str("person");
  if (id !== undefined) {
    if (v.has("name") || v.has("role")) throw new Error("--person pairs another device of someone: it takes no --name or --role");
    if (!/^p_[a-z2-7]{8}$/.test(id)) throw new Error(`'${id}' is not a person id (p_…)`);
    person = getPerson(o.db, id);
    if (!person || person.removedAt !== undefined) throw new Error(`no person ${id}; \`fleetd people\` lists them`);
  } else {
    const roleText = v.str("role");
    const role = roleText === undefined ? "member" : parseHubRole(roleText);
    if (role === undefined) throw new Error("--role must be member, admin or owner");
    const name = v.str("name") === undefined ? undefined : cleanName(v.str("name")!);
    if (name === undefined) throw new Error("a new person needs a name: fleetd invite --name <name>");
    person = createPerson(o.db, name, role);
  }
  const { minted, inviteId } = createInvite(o.db, person.personId);
  announcePeople(o.db, "invited", person, `${person.name} was invited as ${person.role}`, inviteId);
  const urls = localHubUrls(o.home);
  const link = deepLink(urls[0]!, minted.code);
  let out = `Invited ${person.name} (${person.personId}) as ${person.role}.\nInvite link:  ${link}\nCode:         ${minted.code}  (single use, valid until ${minted.expiresAt})\nWorkspace:    ${urls[0]}\n`;
  if (urls.length > 1) out += `  or:         ${urls.slice(1).join(", ")}\n`;
  out += `\nSend ${person.name} the link, or the code and workspace address to enter in the fleetd app. The device it pairs is theirs.\nTake it back with \`fleetd invite revoke ${inviteId}\`.\n`;
  // A workspace on this computer's loopback only: the link reaches nobody else's.
  if (phoneUrl(urls) === undefined) out += `\nOnly this computer reaches ${urls[0]}, so ${person.name} can't join from theirs yet. ${loopbackOnlyFix("their computer", "send them a new invite")}\n`;
  return out;
}

function listInvites(db: Db): string {
  const invites = openInvites(db);
  if (invites.length === 0) return "No open invites. `fleetd invite` makes one.\n";
  return invites.map((i) => `${i.inviteId}  ${i.person.name}  until ${i.expiresAt}\n`).join("");
}

function revoke(db: Db, id: string): string {
  if (!/^inv_[a-z2-7]{8}$/.test(id)) throw new Error(`'${id}' is not an invite id (inv_…)`);
  const found = revokeInvite(db, id);
  if (!found) throw new Error(`no invite ${id}; \`fleetd invite list\` lists the open ones`);
  const [invite, revoked] = found;
  if (!revoked) return `Invite ${id} is ${invite.state}: nothing to revoke.\n`;
  const joined = listKeys(db).some((k) => k.person?.personId === invite.person.personId);
  const invited = getPerson(db, invite.person.personId);
  if (!joined && invited && invited.removedAt === undefined && invited.role !== "owner") {
    removePerson(db, invite.person.personId);
  }
  announcePeople(db, "invite_revoked", invite.person, `The invite for ${invite.person.name} was revoked`, id);
  return `Revoked the invite for ${invite.person.name}.\n`;
}

/**
 * `fleetd people`, on the workspace `--workspace` and `--key-file` name, else this computer's `fleetd login`, else the
 * one on this machine (`home` picks it over the sign-in), as Hub.connect picks for the other workspace commands. With
 * none of them it says "Run `fleetd login` first." and makes nothing.
 */
export function peopleCommand(argv: string[], home?: string): CliResult | Promise<CliResult> {
  const v = parsed(argv, { workspace: "str", "key-file": "str" });
  if (!(v instanceof Object && "positionals" in v)) return v;
  let hub: [string, string] | undefined;
  try {
    hub = hubFlags(v);
  } catch (error) {
    return usage((error as Error).message);
  }
  const p = v.positionals;
  let role: HubRole | undefined;
  if (p.length === 3 && p[0] === "role") {
    role = parseHubRole(p[2]!);
    if (role === undefined) return usage("the role must be owner, admin or member");
  } else if (!(p.length === 0 || (p.length === 2 && p[0] === "remove"))) {
    return usage("expected people, people role <personId> <role> or people remove <personId>");
  }
  const remote = hub !== undefined || (home === undefined && signedInKey() !== undefined);
  if (remote || !localWorkspace(resolveHome(home))) return onWorkspace(hub, home, p, role);
  if (p.length === 0) return withHub(home, (o) => listAll(o.db));
  if (role !== undefined) return withHub(home, (o) => setRole(o.db, p[1]!, role));
  return remove(home, p[1]!);
}

/** `fleetd people` through the workspace's tools, as a person's device (people_list, person_set, person_remove). */
async function onWorkspace(flags: [string, string] | undefined, home: string | undefined, p: string[], role: HubRole | undefined): Promise<CliResult> {
  const { Exit, Hub } = await import("./time.ts");
  try {
    // With no sign-in and no workspace here, this says "Run `fleetd login` first." (Exit 4).
    const hub = await Hub.connect(flags, home, "people");
    if (p.length === 0) return ok(listed(await hub.call("people_list", {})));
    let id: string;
    try {
      id = personId(p[1]!);
    } catch (error) {
      return fail((error as Error).message);
    }
    if (role !== undefined) {
      const out = await hub.call("person_set", { personId: id, role });
      return ok(`${out?.person?.name ?? id} is now ${role}.\n`);
    }
    const out = await hub.call("person_remove", { personId: id });
    const revoked = typeof out?.revoked === "number" ? out.revoked : 0;
    return ok(`Removed ${out?.person?.name ?? id}; signed out ${revoked} device(s). What waited on them waits on the workspace's owner now.\n`);
  } catch (error) {
    if (error instanceof Exit) return err(error.code, "");
    throw error;
  }
}

/** people_list as `listAll` writes the database's: a member sees their own devices only, so only theirs are listed. */
export function listed(out: any): string {
  const people: any[] = Array.isArray(out?.people) ? out.people : [];
  const devices: any[] = Array.isArray(out?.devices) ? out.devices : [];
  const me = typeof out?.me === "string" ? out.me : undefined;
  const seesAll = people.some((person) => person?.personId === me && (person.role === "owner" || person.role === "admin"));
  let text = "";
  for (const person of people) {
    text += `${person.personId}  ${person.name}  ${person.role}\n`;
    if (!seesAll && person.personId !== me) continue;
    const theirs = devices.filter((k) => k?.person?.personId === person.personId);
    if (theirs.length === 0) text += "    no devices yet\n";
    for (const k of theirs) {
      text += `    ${k.keyId}  ${k.name}  last used ${k.lastUsedAt ?? "never"}\n`;
      if (k.app !== undefined) text += `      app ${appWords(k.app as AppBuild)}${typeof k.app.reportedAt === "string" ? `, said ${k.app.reportedAt}` : ""}\n`;
    }
  }
  return text;
}

function listAll(db: Db): string {
  const keys = listKeys(db);
  const apps = appLines(db);
  let out = "";
  for (const person of listPeople(db, false)) {
    out += `${person.personId}  ${person.name}  ${person.role}\n`;
    const devices = keys.filter((k) => k.kind === "human" && k.revokedAt === undefined && k.person?.personId === person.personId);
    if (devices.length === 0) out += "    no devices yet\n";
    for (const k of devices) {
      out += `    ${k.keyId}  ${k.name}  last used ${k.lastUsedAt ?? "never"}\n`;
      const app = apps.get(k.keyId);
      if (app !== undefined) out += `      ${app}\n`;
    }
  }
  return out;
}

/** Each device's phone app as it last said (hub/app_builds), as its log line says it; none on a hub from before. */
function appLines(db: Db): Map<string, string> {
  const out = new Map<string, string>();
  try {
    for (const r of db.conn.query<{ key_id: string; app: string; reported_ms: number }, []>("SELECT key_id, app, reported_ms FROM app_builds").all()) {
      out.set(r.key_id, `app ${appWords(JSON.parse(r.app) as AppBuild)}, said ${new Date(r.reported_ms).toISOString()}`);
    }
  } catch {
    // No table yet, or a row this fleetd can't read.
  }
  return out;
}

function personId(id: string): string {
  if (!/^p_[a-z2-7]{8}$/.test(id)) throw new Error(`'${id}' is not a person id (p_…); \`fleetd people\` lists them`);
  return id;
}

function setRole(db: Db, raw: string, role: HubRole): string {
  const id = personId(raw);
  const person = getPerson(db, id);
  if (!person || person.removedAt !== undefined) throw new Error(`no person ${id}`);
  if (person.role === "owner" && role !== "owner" && otherOwners(db, id) === 0) {
    throw new Error(`${person.name} is the workspace's only owner: make someone who has joined an owner first`);
  }
  const after = setPersonRole(db, id, role);
  if (!after) throw new Error(`no person ${id}`);
  announcePeople(db, "role_changed", after, `${after.name} is now ${role}`);
  return `${after.name} is now ${role}.\n`;
}

/**
 * `people remove`: the app's way (hub/people/leave.ts), on a hub made over the home's database. Their devices are signed
 * out, their accounts forgotten, and what waited on them in the chats waits on the owner.
 */
async function remove(home: string | undefined, raw: string): Promise<CliResult> {
  let o;
  try {
    o = open(home);
  } catch (error) {
    return fail((error as Error).message);
  }
  try {
    const id = personId(raw);
    writable(o.db, "Removing a person");
    const [{ Hub }, { removeFromWorkspace }] = await Promise.all([import("../hub/api/hub.ts"), import("../hub/people/leave.ts")]);
    const hub = new Hub({ home: o.home, listen: { host: "127.0.0.1", port: 4790 } }, o.db, systemClock);
    const { person, revoked } = await removeFromWorkspace(hub, id);
    return ok(`Removed ${person.name}; signed out ${revoked} device(s). What waited on them waits on the workspace's owner now.\n`);
  } catch (error) {
    return fail((error as Error).message.replace(/\.$/u, ""));
  } finally {
    o.db.conn.close();
  }
}
