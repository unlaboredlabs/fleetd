// The Hub group's rules, pure and tested: who sees the page, what each row of People offers the person looking at it,
// and the invites still open. The hub enforces all of it again (people_list, person_set, person_remove); these only
// keep the page from offering what it would refuse.
import type { AgentKeyInfo, GithubAccount, HubRole, Invite, PeopleListOutput, Person, PersonClaude } from "../../../shared/contracts";
import { theirRunsOn } from "../settings/claudeModel";

// Shared with main, whose Mac setup window offers the hub's Update to an admin (main/macSetup.ts).
export { administers } from "../../../shared/hub";

export const ROLE_WORD: Readonly<Record<string, string>> = { owner: "Owner", admin: "Admin", member: "Member" };
export const roleWord = (role: HubRole): string => ROLE_WORD[role] ?? role;

/** What each role may do, in a line, under the role picker. */
export const ROLE_HELP: Readonly<Record<string, string>> = {
  owner: "Everything an admin does, and makes or removes owners.",
  admin: "Invites and removes people, and changes workspace-wide settings.",
  member: "Works in every bot, but can't see the Workspace pages in Settings.",
};

export interface PersonRow {
  readonly person: Person;
  readonly devices: ReadonlyArray<AgentKeyInfo>;
  readonly you: boolean;
  /** Invited and not joined yet: an open invite and no device. */
  readonly invited: boolean;
  /** The roles the viewer may set; empty when they may not change this person's. */
  readonly roles: ReadonlyArray<HubRole>;
  readonly removable: boolean;
  /** Why the row offers nothing, when it doesn't. */
  readonly why?: string;
}

/**
 * Every person not removed, oldest first as the hub lists them, each with their devices and what `me` may change.
 * Only an owner makes, unmakes or removes an owner; nobody changes their own role or removes themselves here, so the
 * hub always keeps an owner and nobody locks themselves out by a slip.
 */
export function peopleRows(list: Pick<PeopleListOutput, "people" | "devices" | "invites">, me: Person | undefined): PersonRow[] {
  const owner = me?.role === "owner";
  const admin = owner || me?.role === "admin";
  return list.people
    .filter((p) => p.removedAt === undefined)
    .map((person) => {
      const devices = list.devices.filter((d) => d.person?.personId === person.personId && d.revokedAt === undefined);
      const invited = devices.length === 0 && list.invites.some((i) => i.state === "open" && i.person.personId === person.personId);
      const you = me !== undefined && person.personId === me.personId;
      const base = { person, devices, you, invited };
      if (!admin) return { ...base, roles: [], removable: false };
      if (you) return { ...base, roles: [], removable: false, why: "Someone else changes your own role." };
      if (person.role === "owner" && !owner) return { ...base, roles: [], removable: false, why: "Only an owner changes an owner." };
      return { ...base, roles: owner ? ["owner", "admin", "member"] : ["admin", "member"], removable: true };
    });
}

/** The invites still waiting for a device, newest first. */
export const openInvites = (invites: ReadonlyArray<Invite>): Invite[] =>
  invites.filter((i) => i.state === "open").toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

/** "Expires in 6 days", "Expires in 5 h", "Expires within the hour", "Expired". */
export function expiresLine(expiresAt: string, nowMs: number): string {
  const left = Date.parse(expiresAt) - nowMs;
  if (Number.isNaN(left) || left <= 0) return "Expired";
  const h = Math.floor(left / 3_600_000);
  if (h < 1) return "Expires within the hour";
  if (h < 48) return `Expires in ${String(h)} h`;
  // To the nearest day: a 7-day invite just sent reads 7 days, never 6.
  return `Expires in ${String(Math.round(left / 86_400_000))} days`;
}

/** "2 devices", "1 device", "No device yet". */
/** A person's devices by name, each name once with how many: "Chrome on Mac ×2, Ada's iPhone". */
export const deviceNames = (names: ReadonlyArray<string>): string => {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, n]) => (n === 1 ? name : `${name} ×${String(n)}`)).join(", ");
};

export const devicesLine = (n: number): string => (n === 0 ? "No device yet" : `${String(n)} ${n === 1 ? "device" : "devices"}`);

/** A name the hub takes: 1 to 80 characters on one line. Undefined when it is fine. */
export function nameProblem(name: string): string | undefined {
  const t = name.trim();
  if (t === "") return "Give them a name.";
  if (/[\r\n]/u.test(t)) return "One line.";
  if (Array.from(t).length > 80) return "80 characters at most.";
  return undefined;
}

/**
 * A person's accounts on their People row, in one line: what the work they start runs on in Claude, and the GitHub
 * their PRs open as. A part the hub doesn't say (an older hub, or no GitHub App yet) is left out; null when both are.
 */
export function accountsLine(claude: PersonClaude | undefined, github: { readonly account?: GithubAccount } | undefined, githubApp: boolean, noMachine = false): string | null {
  const parts: string[] = [];
  if (claude !== undefined) {
    const failed = claude.subscription?.lastTest?.ok === false && claude.runsOn.kind === "account" && claude.runsOn.account.kind !== "hub";
    parts.push(`Claude: ${theirRunsOn(claude.runsOn, noMachine)}${failed ? ", its last Test failed" : ""}`);
  }
  if (githubApp && github !== undefined) {
    const a = github.account;
    parts.push(`GitHub: ${a === undefined ? "not connected" : a.lapsed === true ? `${a.login}, needs connecting again` : a.login}`);
  }
  return parts.length === 0 ? null : parts.join(" · ");
}
