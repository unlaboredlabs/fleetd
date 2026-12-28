// A base that requires a PR's branch to be up to date before it merges (the hub's hub/train/up_to_date.ts): a
// ruleset's "Require branches to be up to date before merging", or classic protection's strict status checks. GitHub
// then refuses a PR whose base moved since its CI, so in "Merge, then verify" PRs side by side still land one CI run at
// a time: each one GitHub refuses is rebased and its CI runs again, never counted as a failure (./merge.ts `merging`).
// The apps say so under How it merges (`project_settings_get` upToDate), and an admin turns that one setting off from
// there (`project_settings_set` upToDateOff), nothing else of the rule.
//
// The hub's rules and words aren't in the package (its file isn't exported): they are copied here, each saying so.
// The base's rules are read as the train reads them (./github.ts `rules`), and changed through the team's App
// (./github.ts `upToDateGithub`), which needs the repo's Administration permission to.
//
// The settings never wait on GitHub for it (avoiding serial per-repo API reads when opening settings). They answer from
// what the repo's `train_main_ci` row keeps; a rule never read, or read KEPT_MS ago, is read beside the answer,
// every repo's at once, and kept. When that changes the line, every open app is told, as by any change to the
// settings, and reads them again: the line fills in its own place.
import { hostOf } from "fleetd/shared/git_host";
import { isoMs } from "fleetd/hub/store/time";
import type { ProjectRef, UpToDateRule } from "fleetd/contracts";
import { ToolError } from "fleetd/shared/errors";
import type { UpToDate } from "fleetd/hub/train/host_types";
import { append, perInstance, type Service, type Tx } from "../area.ts";
import { supported, type Unsupported } from "../github/unsupported.ts";
import type { TrainDeps } from "./changes.ts";
import { anyUpToDate } from "./any_host.ts";
import { rulesAgain } from "./merge.ts";
import { mergeModeOf } from "../projects/store.ts";
import * as ci from "./main_ci.ts";
import { warnHourly } from "./warn.ts";

export const NONE: UpToDate = { rulesets: [], orgRulesets: [], classic: false };

/** Whether `u` requires up-to-date branches anywhere (the hub's `required`). */
export const required = (u: UpToDate) => u.rulesets.length > 0 || u.orgRulesets.length > 0 || u.classic;

/** From a base's rules (`rules/branches/<base>`) and its classic protection (GraphQL's `branchProtectionRule`), the hub's `upToDateFrom`. */
export function upToDateFrom(rules: unknown, classic: unknown): UpToDate {
  const out: UpToDate = { rulesets: [], orgRulesets: [], classic: false };
  if (Array.isArray(rules)) {
    for (const rule of rules as Record<string, any>[]) {
      if (rule?.type !== "required_status_checks" || rule.parameters?.strict_required_status_checks_policy !== true) continue;
      const id = rule.ruleset_id;
      if (typeof id !== "number") continue;
      const list = rule.ruleset_source_type === "Organization" ? out.orgRulesets : out.rulesets;
      if (!list.includes(id)) list.push(id);
    }
  }
  const c = classic as Record<string, any> | null | undefined;
  if (c?.requiresStrictStatusChecks === true) out.classic = true;
  return out;
}

/** GitHub's words for a merge it refuses because the PR's branch is behind its base (the hub's `behind`). */
export const behind = (message: string) => /not up to date|base branch was modified|head branch is not up to date|branch is out-of-date/i.test(message);

/** A ruleset's rules with up-to-date branches no longer required, every other rule and parameter as it was (the hub's). */
export function withoutUpToDate(rules: unknown): unknown[] {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule) => {
    if (rule?.type !== "required_status_checks") return rule;
    return { ...rule, parameters: { ...(rule.parameters ?? {}), strict_required_status_checks_policy: false } };
  });
}

/** The line the apps show under the control while `base` of `repo` requires up-to-date branches (the hub's `upToDateLine`). */
export function upToDateLine(repo: string, base: string, u: UpToDate): string {
  const org = u.rulesets.length === 0 && !u.classic && u.orgRulesets.length > 0;
  const line = `${repo}'s ${base} requires branches to be up to date, so PRs still land one at a time.`;
  return org ? `${line} An organization owner turns that off in its ruleset.` : line;
}

/** What the rule's edit asks of GitHub as the team's App. */
export type UpToDateGithub = {
  /** Turns off "require branches to be up to date" on `base`, in each of the repo's own rulesets and classic protection `u` names. */
  turnOffStrict(service: Service, team: string, repo: string, base: string, u: UpToDate): Promise<void | Unsupported>;
  defaultBranch(service: Service, team: string, repo: string): Promise<string>;
};

/** What the settings read and change it through: the train's GitHub and host, and the edits'. */
export type UpToDateDeps = { train: TrainDeps; github: UpToDateGithub };

// Made at the first call, not as the module loads: ./github.ts reads this module's rules, and the projects area's
// settings, which call this, load before the train's deps (./deps.ts) do.
let serviceDeps: UpToDateDeps | undefined;
async function serviceOf(): Promise<UpToDateDeps> {
  const { TRAIN } = await import("./deps.ts");
  return (serviceDeps ??= { train: TRAIN, github: anyUpToDate() });
}

/** The repos whose train is the project's: the ones the train merges into for it. */
async function trainRepos(tx: Tx, r: ProjectRef): Promise<string[]> {
  return (await tx<{ repo: string }[]>`select repo from trains where machine_id = ${r.machineId} and project_id = ${r.projectId} order by repo`).map((row) => row.repo);
}

/** The repo's default branch: kept on its main-CI row once the watch read it, else asked. */
async function baseOf(service: Service, team: string, repo: string, d: UpToDateDeps): Promise<string> {
  const kept = await service.db.transaction(team, (tx) => ci.baseOf(tx, repo));
  return kept ?? (await d.github.defaultBranch(service, team, repo));
}

/** How long a repo's rule answers the settings before an open reads it again (the train's own RULES_TTL_MS). */
export const KEPT_MS = 10 * 60_000;

/** A base's rule as its repo's row keeps it: null where it requires none. */
type Kept = { base: string; upToDate: UpToDate; admin: boolean } | null;

/** The rule on `repo`'s default branch, read now; null where it requires none (the hub's `ruleOf`, read fresh). */
async function ruleOf(service: Service, team: string, repo: string, d: UpToDateDeps): Promise<Kept> {
  const base = await baseOf(service, team, repo, d);
  const rules = await d.train.github.rules(service, team, repo, base);
  const u = rules.upToDate ?? NONE;
  return required(u) ? { base, upToDate: u, admin: rules.admin === true } : null;
}

/** The rule kept on the repo's row, and when it was read; undefined where it never was. */
async function keptOf(tx: Tx, repo: string): Promise<[Kept, number] | undefined> {
  const [row] = await tx<{ up_to_date: Kept; up_to_date_ms: string | null }[]>`select up_to_date, up_to_date_ms from train_main_ci where repo = ${repo}`;
  return row?.up_to_date_ms == null ? undefined : [row.up_to_date, Number(row.up_to_date_ms)];
}

async function keep(tx: Tx, repo: string, kept: Kept, atMs: number): Promise<void> {
  await ci.row(tx, repo);
  await tx`update train_main_ci set up_to_date = ${kept === null ? null : JSON.stringify(kept)}::text::jsonb, up_to_date_ms = ${atMs} where repo = ${repo}`;
}

/** The line the settings show of a kept rule (the hub's). */
function ruleFrom(repo: string, k: NonNullable<Kept>): UpToDateRule {
  return { repo, base: k.base, line: upToDateLine(repo, k.base, k.upToDate), canTurnOff: (k.upToDate.rulesets.length > 0 || k.upToDate.classic) && k.admin };
}

/** Each repo's read under way on this instance, by team and repo: opens side by side start one. */
const reading = perInstance(() => new Map<string, Promise<void>>());

/**
 * Reads `repo`'s rule beside the settings' answer and keeps it; when its line is not what the settings said (`was`),
 * every open app is told and reads them again. A read GitHub refuses keeps what was, and the next open tries again; one
 * that ends after the rule was kept again (`upToDateOff` turned it off meanwhile) keeps nothing.
 */
function readBeside(service: Service, team: string, r: ProjectRef, repo: string, was: Kept | undefined, given: UpToDateDeps | undefined): void {
  const key = `${team}\u0000${repo}`;
  if (reading(service).has(key)) return;
  const read = (async () => {
    const started = service.clock.now();
    const now = await ruleOf(service, team, repo, given ?? (await serviceOf()));
    const said = (k: Kept | undefined) => (k ? ruleFrom(repo, k).line : undefined);
    await service.db.transaction(team, async (tx) => {
      await ci.row(tx, repo);
      // Kept again since this read began (a Turn off, another instance's read): that one is the newer, and stands.
      const since = await keptOf(tx, repo);
      if (since && since[1] >= started) return;
      const at = service.clock.now();
      await keep(tx, repo, now, at);
      if (said(now) === said(was)) return;
      const summary = now ? `${repo}'s ${now.base} requires branches to be up to date` : `${repo} no longer requires branches to be up to date`;
      await append(tx, service.clock, { at: isoMs(at), type: "project.settings", machineId: r.machineId, projectId: r.projectId, summary, data: { upToDate: repo } });
    });
  })()
    .catch((error: Error) => warnHourly(service, `up to date ${key}`, error.message, `train: ${repo}'s up-to-date rule not read for its settings: ${error.message}`))
    .finally(() => reading(service).delete(key));
  reading(service).set(key, read);
}

/** A kept up-to-date rule row for one repo: its repo name and its kept rule + timestamp (undefined if never read). */
export type KeptUpToDate = [string, [Kept, number] | undefined];

/** Reads a bot's train repos and their cached up-to-date rules in one query (when `verify_after` is on). */
export async function readUpToDateIn(tx: Tx, r: ProjectRef, mergeMode?: string | null): Promise<KeptUpToDate[]> {
  const mode = mergeMode !== undefined ? mergeMode : await mergeModeOf(tx, r);
  if (mode !== "verify_after") return [];
  const rows = await tx<{ repo: string; up_to_date: Kept; up_to_date_ms: string | null }[]>`
    select t.repo, c.up_to_date, c.up_to_date_ms
    from trains t
    left join train_main_ci c on c.repo = t.repo
    where t.machine_id = ${r.machineId} and t.project_id = ${r.projectId}
    order by t.repo`;
  return rows.map((row) => [row.repo, row.up_to_date_ms == null ? undefined : [row.up_to_date, Number(row.up_to_date_ms)]]);
}

/** Formats kept up-to-date rules and kicks off background refreshes for missing or stale entries (outside any TX). */
export function applyUpToDate(service: Service, team: string, r: ProjectRef, kept: KeptUpToDate[], given?: UpToDateDeps): UpToDateRule[] {
  const now = service.clock.now();
  const out: UpToDateRule[] = [];
  for (const [repo, k] of kept) {
    if (!k || now - k[1] >= KEPT_MS) readBeside(service, team, r, repo, k?.[0], given);
    if (k?.[0]) out.push(ruleFrom(repo, k[0]));
  }
  return out;
}

/**
 * Turns off "require branches to be up to date" on `repo`'s default branch, in its own rulesets and classic protection,
 * and nothing else (the hub's `turnOff`); the caller is an admin. An organization's ruleset is its owners': it says so
 * and changes nothing. The repo's name as kept.
 */
export async function upToDateOff(service: Service, team: string, r: ProjectRef, repo: string, given?: UpToDateDeps): Promise<string> {
  const name = repo.toLowerCase();
  const repos = await service.db.transaction(team, (tx) => trainRepos(tx, r));
  if (!repos.includes(name)) throw new ToolError("invalid", `${repo} is not one of this bot's repos on its merge train.`, `Give one of its repos on ${hostOf(name).name}.`);
  const d = given ?? (await serviceOf());
  const host = hostOf(name).name;
  const fix = `A repo admin turns off "Require branches to be up to date" in its ruleset on ${host}.`;
  try {
    const read = await ruleOf(service, team, name, d);
    if (!read) {
      await service.db.transaction(team, (tx) => keep(tx, name, null, service.clock.now()));
      return name;
    }
    const { base, upToDate: u } = read;
    if (u.rulesets.length === 0 && !u.classic) throw new ToolError("failed", `${repo}'s ${base} has it from an organization ruleset.`, "An organization owner turns it off there.");
    supported(await d.github.turnOffStrict(service, team, name, base, u), "turn off a branch rule");
    // The train reads the rules again before its next merge, and the settings, on any instance, show none.
    await rulesAgain(service, team, name, base);
    await service.db.transaction(team, (tx) => keep(tx, name, null, service.clock.now()));
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("failed", `${host} didn't change ${repo}'s rule: ${(error as Error).message}`, fix);
  }
  return name;
}
