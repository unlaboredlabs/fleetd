// The audit log's lines of tool calls (the hub's audit/record.ts `observeCall` and its PLANS, in its words): who
// changed people, invites, devices, a bot's safety settings, a bot archived, brought back or deleted, the workspace's settings and
// connections, and who answered an approval. Each tool's plan is made before the call, in a transaction as the team
// (a deleted thing's name is gone after); the line is written as the call went through, in its own transaction for a
// tool that holds one, or as `refused` when the workspace refused it (`forbidden`), in one of its own. A call that
// failed otherwise changed nothing and writes nothing. Never a value or chat content: names, labels, settings' names
// and their new choices.
import type { InviteCreateOutput, PaymentCard, ProjectRef } from "fleetd/contracts";
import { cardLabel } from "fleetd/hub/approvals/purchase_rules";
import { APPROVAL_WORDS, SETTING_WORDS } from "fleetd/hub/projects/tighten_rules";
import { codingToolName } from "fleetd/shared/tool_options";
import type { ToolName } from "fleetd/tools";
import { type Call, type Caller, isHuman, type Observed, type Observer, type Tx } from "../area.ts";
import { get as requestGet } from "../chat/requests.ts";
import { getKey } from "../keys/index.ts";
import { invites } from "../pair/codes.ts";
import { ownGoogle } from "../plugs/own.ts";
import { openFor, train as trainOf } from "../train/records.ts";
import { cardLabelOf } from "../vault/cards.ts";
import { type Actor, audit, type AuditLine } from "./record.ts";

type Input = Record<string, unknown>;
/** What a call would write, its summary as done ("Set Ask me before it acts to Never"); `did` says from the output whether the call
 * did it at all (model_signin's first call only starts a sign-in). */
type Planned = Omit<AuditLine, "actor" | "outcome"> & { did?: (output: Input) => boolean };
type Plan = (tx: Tx, input: Input, caller: Caller, now: number) => Promise<Planned | undefined>;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

async function personName(tx: Tx, id: unknown): Promise<string | undefined> {
  if (typeof id !== "string") return undefined;
  const [row] = await tx<{ name: string }[]>`select name from people where person_id = ${id}`;
  return row?.name;
}

/** Who did it: a person's device as the person, any other key as an agent by its name. */
export const actorOf = (caller: Caller): Actor =>
  isHuman(caller) && caller.person !== undefined ? { kind: "person", personId: caller.person.personId } : { kind: "agent", name: caller.name };

const refOf = (input: Input): ProjectRef | undefined =>
  typeof input.machineId === "string" && typeof input.projectId === "string" ? { machineId: input.machineId, projectId: input.projectId } : undefined;
const botOf = (r: Partial<ProjectRef> | undefined): ProjectRef | undefined =>
  typeof r?.machineId === "string" && typeof r.projectId === "string" ? { machineId: r.machineId, projectId: r.projectId } : undefined;

/** A bot's name before the call. */
async function titleOf(tx: Tx, bot: ProjectRef | undefined): Promise<string | undefined> {
  if (!bot) return undefined;
  const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from projects where machine_id = ${bot.machineId} and project_id = ${bot.projectId}`;
  return row?.title ?? undefined;
}

const MERGERS: Record<string, string> = { people: "a person", fleetd: "fleetd" };
const LANDINGS: Record<string, string> = { pull_requests: "through pull requests", fleetd: "in fleetd, without pull requests" };
const MERGE_MODES: Record<string, string> = { test_first: "Test, then merge", verify_after: "Merge, then verify" };
/** project_settings_set's fields, as the bot's Settings names them; its look (colour, shape) isn't audited. */
const BOT_SETTINGS: Record<string, string> = {
  title: "name",
  issueOrders: "issues as orders",
  proofByUse: "checks on screens",
  simpleMode: "Simple mode",
  ownMachinesOnly: "own machines only",
  cheapHelpers: "cheap helpers",
  repo: "repo",
  setup: "worktree setup",
  mergeRules: "merge rules",
  upToDateOff: "up-to-date rule",
  reviewSecondOpinion: "second opinion",
  reviewSecondOpinionAuto: "second opinion",
  reviewSecondOpinionModel: "second opinion",
  profileGuide: "Which profile for what",
};

const botSettings: Plan = async (_tx, input) => {
  const parts: string[] = [];
  if (typeof input.merges === "string") parts.push(`who merges to ${MERGERS[input.merges] ?? input.merges}`);
  if (typeof input.mergeMode === "string") parts.push(`how it merges to ${MERGE_MODES[input.mergeMode] ?? input.mergeMode}`);
  const landing = input.landing as { repo: string; how: string } | undefined;
  if (landing) parts.push(`how ${landing.repo}'s changes land to ${LANDINGS[landing.how] ?? landing.how}`);
  if (typeof input.review === "string") parts.push(`review to ${input.review}`);
  if (typeof input.leadProfile === "string") parts.push(`the lead's profile to ${input.leadProfile}`);
  if (Array.isArray(input.profiles)) parts.push("its profiles");
  const named = [...new Set(Object.keys(BOT_SETTINGS).filter((k) => input[k] !== undefined).map((k) => BOT_SETTINGS[k] as string))];
  if (parts.length === 0 && named.length === 0) return undefined;
  const summary = [parts.length > 0 ? `Set ${parts.join(", ")}` : "", named.length > 0 ? `Changed the bot's ${named.join(", ")}` : ""].filter((s) => s !== "").join("; ");
  return { kind: "bot.settings", bot: refOf(input), target: parts.length > 0 ? "Merging" : named.join(", "), summary };
};

async function automation(tx: Tx, id: unknown): Promise<{ bot: ProjectRef; name: string } | undefined> {
  if (typeof id !== "string") return undefined;
  const [row] = await tx<{ machine_id: string; project_id: string; name: string | null }[]>`
    select machine_id, project_id, data ->> 'name' as name from automations where automation_id = ${id}`;
  return row ? { bot: { machineId: row.machine_id, projectId: row.project_id }, name: row.name ?? "an automation" } : undefined;
}

const automationPlan =
  (verb: (input: Input) => string): Plan =>
  async (tx, input) => {
    const a = await automation(tx, input.automationId);
    return { kind: "bot.settings", ...(a ? { bot: a.bot } : {}), target: a?.name ?? "an automation", summary: `${verb(input)} the automation "${a?.name ?? "?"}"` };
  };

const workspace = (summary: string, target?: string): Planned => ({ kind: "workspace.settings", summary, ...(target ? { target } : {}) });
const connection = (added: boolean, what: string): Planned => ({ kind: added ? "connection.added" : "connection.removed", target: what, summary: `${added ? "Connected" : "Disconnected"} ${what}` });
const scopeName = (scope: unknown) => ((scope as { kind?: string } | undefined)?.kind === "person" ? "their own" : "the workspace's");
const fixed = (planned: Planned): Plan => async () => planned;
/** A person's own sign-in on a provider beside Claude, as Claude's subscription is said (the hub's words). */
const PROVIDER_TITLES: Record<string, string> = { google: "Google Antigravity", openai: "OpenAI", xai: "Grok Build" };
const subscriptionOf = (provider: unknown) => `their ${(typeof provider === "string" ? PROVIDER_TITLES[provider] : undefined) ?? "model"} subscription`;

async function requestOf(tx: Tx, id: unknown): Promise<{ projectRef: ProjectRef; text: string; kind: string; signIn: boolean } | undefined> {
  const r = typeof id === "string" ? await requestGet(tx, id) : undefined;
  return r ? { projectRef: r.projectRef, text: r.text, kind: r.kind, signIn: r.secureInput?.signIn !== undefined } : undefined;
}

/** An added model endpoint as it is called before the call. */
async function endpointOf(tx: Tx, input: Input): Promise<{ name?: string; endpoint: string }> {
  const [row] = await tx<{ name: string }[]>`select name from ai_connections where id = ${str(input.connectionId) ?? ""}`;
  return row ? { name: row.name, endpoint: `the model endpoint ${row.name}` } : { endpoint: "a model endpoint" };
}
/** Its test passed, so it was saved. */
const tested = (output: Input) => output.failure === undefined && output.needsModel !== true;

/** Each audited tool's line, made before it runs. */
const PLANS: Partial<Record<ToolName, Plan>> = {
  invite_create: async (tx, input) => {
    const name = str(input.name) ?? (await personName(tx, input.personId)) ?? "someone";
    // A new person comes in as a member unless a role is named; another device of someone here keeps theirs.
    const role = str(input.role) ?? (input.personId === undefined ? "member" : undefined);
    return { kind: "invite.created", target: name, summary: role === undefined ? `Invited another device of ${name}` : `Invited ${name} as ${role}` };
  },
  invite_revoke: async (tx, input, _caller, now) => {
    const invite = (await invites(tx, true, now)).find((i) => i.inviteId === input.inviteId);
    const name = invite?.person.name ?? "someone";
    return { kind: "invite.revoked", target: name, summary: `Revoked the invite for ${name}` };
  },
  person_set: async (tx, input) => {
    if (typeof input.role !== "string" || typeof input.personId !== "string") return undefined;
    const [person] = await tx<{ name: string; role: string }[]>`select name, role from people where person_id = ${input.personId}`;
    if (person?.role === input.role) return undefined;
    const name = person?.name ?? "someone";
    return { kind: "person.role", target: name, summary: `Changed ${name}'s role${person ? ` from ${person.role}` : ""} to ${input.role}`, data: { personId: input.personId } };
  },
  person_leave: async (tx, _input, caller) => ({ kind: "person.left", target: (await personName(tx, caller.person?.personId)) ?? caller.person?.name ?? "someone", summary: "Left the workspace" }),
  person_remove: async (tx, input, caller) => {
    const name = (await personName(tx, input.personId)) ?? "someone";
    if (caller.person?.personId === input.personId) return { kind: "person.left", target: name, summary: "Left the workspace" };
    return { kind: "person.removed", target: name, summary: `Removed ${name} from the workspace`, data: { personId: str(input.personId) ?? null } };
  },
  device_revoke: async (tx, input, caller) => {
    const key = typeof input.keyId === "string" ? await getKey(tx, input.keyId) : undefined;
    const device = key?.name ?? "a device";
    const theirs = key?.person !== undefined && key.person.personId !== caller.person?.personId;
    const owner = theirs ? `${(await personName(tx, key?.person?.personId)) ?? key?.person?.name}'s ` : "";
    return { kind: "device.revoked", target: device, summary: `Signed out ${owner}device ${device}` };
  },
  memory_hold_answer: async (_tx, input) => ({
    kind: "bot.settings",
    bot: botOf(input.projectRef as Partial<ProjectRef> | undefined),
    target: "Memory",
    summary: input.keep === true ? "Kept a memory line held for an admin" : "Didn't keep a memory line held for an admin",
  }),
  pr_priority: async (tx, input) => {
    const repo = str(input.repo)!;
    const number = input.number as number;
    const pr = `${repo}#${number}`;
    const bot = (await openFor(tx, repo, number))?.projectRef;
    return { kind: "bot.settings", bot, target: pr, summary: input.urgent ? `Marked ${pr} urgent` : `Removed priority from ${pr}` };
  },
  pr_merge: async (tx, input) => {
    const repo = str(input.repo)!;
    const number = input.number as number;
    const pr = `${repo}#${number}`;
    return { kind: "bot.settings", bot: (await openFor(tx, repo, number))?.projectRef, target: pr, summary: `Pressed Merge on ${pr}` };
  },
  review_choose: async (tx, input) => {
    const repo = str(input.repo);
    const number = typeof input.number === "number" ? input.number : undefined;
    const choice = str(input.choice);
    const label = choice === "round" ? "One more round" : choice === "merge" ? "Merge as is" : (choice ?? "?");
    const pr = repo !== undefined && number !== undefined ? `${repo}#${number}` : "a PR";
    const bot = repo === undefined ? undefined : (await trainOf(tx, repo))?.projectRef;
    return { kind: "bot.settings", bot, target: pr, summary: `Chose "${label}" on ${pr}` };
  },
  project_approvals_set: async (_tx, input) => ({
    kind: "bot.settings",
    bot: refOf(input),
    target: "Approvals",
    summary: `Set ${SETTING_WORDS.approvals} to ${(APPROVAL_WORDS as Record<string, string>)[str(input.mode) ?? ""] ?? str(input.mode) ?? "?"}`,
  }),
  project_settings_set: botSettings,
  project_set: botSettings,
  cap_set: async (_tx, input) => {
    const project = input.project as { projectRef?: ProjectRef; maxAgents?: number; followDefault?: boolean } | undefined;
    if (project !== undefined) {
      const to = project.followDefault === true ? "the workspace's default" : String(project.maxAgents ?? "?");
      return { kind: "bot.settings", bot: botOf(project.projectRef), target: "Max agents", summary: `Set max agents to ${to}` };
    }
    const machine = input.machine as { machineId?: string; maxAgents?: number; auto?: boolean } | undefined;
    if (machine !== undefined) {
      const to = machine.auto === true ? "automatic" : String(machine.maxAgents ?? "?");
      return workspace(`Set max agents on ${machine.machineId ?? "a machine"} to ${to}`, "Max agents");
    }
    return typeof input.cap === "number" ? workspace(`Set the workspace's max agents to ${input.cap}`, "Max agents") : undefined;
  },
  project_card_set: async (tx, input) => {
    // Named by its label with its last four, as the bot's Payments shows it.
    const ref = str(input.card);
    const shown = ref === undefined ? undefined : await cardLabelOf(tx, ref);
    const label = ref === undefined ? undefined : shown ? cardLabel({ ref, ...shown } as PaymentCard) : "a card";
    return { kind: "bot.settings", bot: refOf(input), target: "Card", summary: label === undefined ? "Removed the bot's card" : `Set the bot's card to ${label}` };
  },
  attachment_remove: async (tx, input) => {
    const n = /^F([1-9]\d{0,14})$/.exec(str(input.attachmentId) ?? "")?.[1];
    const [file] = n === undefined ? [] : await tx<{ name: string }[]>`select name from attachments where n = ${n}`;
    return { kind: "bot.settings", bot: botOf(input.projectRef as ProjectRef | undefined), target: "Files", summary: `Removed the file ${file?.name ?? "it no longer has"}` };
  },
  automation_create: async (_tx, input) => {
    const name = str(input.name) ?? "an automation";
    return { kind: "bot.settings", bot: botOf(input.projectRef as ProjectRef | undefined), target: name, summary: `Added the automation "${name}"` };
  },
  automation_update: automationPlan(() => "Changed"),
  automation_pause: automationPlan((input) => (input.paused === true ? "Paused" : "Resumed")),
  automation_rotate: automationPlan(() => "Made a new webhook address for"),
  automation_delete: automationPlan(() => "Deleted"),
  project_archive: async (tx, input) => {
    const bot = refOf(input);
    const title = await titleOf(tx, bot);
    const summary = `${input.archived === false ? "Brought back" : "Archived"} the bot "${title ?? "?"}"`;
    // One that was so already answers with no next step.
    return { kind: "bot.settings", bot, target: title ?? "a bot", summary, did: (output) => output.next !== undefined };
  },
  project_remove: async (tx, input) => {
    const bot = refOf(input);
    const title = await titleOf(tx, bot);
    return { kind: "bot.erased", bot, target: title ?? "a bot", summary: `Deleted the bot "${title ?? "?"}"` };
  },
  approval_answer: async (tx, input) => {
    const request = await requestOf(tx, input.requestId);
    const verb = input.decision === "approve" ? "Approved" : "Denied";
    return {
      kind: "approval.answered",
      bot: request?.projectRef,
      target: request?.kind ?? "approval",
      summary: request !== undefined ? `${verb}: ${request.text}` : `${verb} a request`,
      data: { requestId: str(input.requestId) ?? null },
    };
  },
  sign_in_dismiss: async (tx, input) => {
    const request = await requestOf(tx, input.requestId);
    return {
      kind: "approval.answered",
      bot: request?.projectRef,
      target: "secret",
      summary: request === undefined ? "Skipped a secret asked for" : `${request.signIn ? "Dismissed" : "Skipped the secret asked for"}: ${request.text}`,
      data: { requestId: str(input.requestId) ?? null },
    };
  },
  secret_submit: async (tx, input) => {
    const request = await requestOf(tx, input.requestId);
    return {
      kind: "approval.answered",
      bot: request?.projectRef,
      target: "secret",
      summary: request !== undefined ? `Entered the secret asked for: ${request.text}` : "Entered a secret asked for",
      data: { requestId: str(input.requestId) ?? null },
    };
  },
  mcp_server_set: async (_tx, input) => connection(true, `${scopeName(input.scope)} tool server ${str(input.name) ?? ""}`.trim()),
  mcp_server_remove: async (_tx, input) => connection(false, `${scopeName(input.scope)} tool server ${str(input.name) ?? ""}`.trim()),
  // Google on the workspace's own key, as on a hub.
  google_connect: async () => (ownGoogle() ? connection(true, "Google") : undefined),
  google_key_set: async () => (ownGoogle() ? connection(true, "the workspace's Composio key") : undefined),
  github_connect: fixed(connection(true, "their GitHub account")),
  github_disconnect: fixed(connection(false, "their GitHub account")),
  github_app_remove: fixed(connection(false, "the workspace's GitHub App")),
  claude_subscription_set: fixed(connection(true, "their Claude subscription")),
  claude_subscription_remove: fixed(connection(false, "their Claude subscription")),
  claude_signin: async () => ({ ...connection(true, "their Claude subscription"), did: (output) => output.signedIn === true }),
  model_signin: async (_tx, input) => ({ ...connection(true, subscriptionOf(input.provider)), did: (output) => typeof output.signedIn === "string" }),
  model_signin_remove: async (_tx, input) => connection(false, subscriptionOf(input.provider)),
  claude_hub_api_set: fixed(connection(true, "the workspace's Anthropic API key")),
  claude_hub_api_remove: fixed(connection(false, "the workspace's Anthropic API key")),
  gemini_key_set: fixed(connection(true, "the workspace's Gemini key")),
  gemini_key_remove: fixed(connection(false, "the workspace's Gemini key")),
  openai_key_set: fixed(connection(true, "the workspace's OpenAI key")),
  openai_key_remove: fixed(connection(false, "the workspace's OpenAI key")),
  xai_key_set: fixed(connection(true, "the workspace's xAI key")),
  xai_key_remove: fixed(connection(false, "the workspace's xAI key")),
  onepassword_set: fixed(connection(true, "1Password")),
  onepassword_remove: fixed(connection(false, "1Password")),
  tailnet_connect: fixed(connection(true, "Tailscale")),
  tailnet_disconnect: fixed(connection(false, "Tailscale")),
  claude_settings_set: fixed(workspace("Changed how agents use Claude", "Claude")),
  ai_picks_set: async (_tx, input) => {
    const part = input.part === "leads" ? "Leads" : "Agents";
    const pick = input.pick as { model?: unknown } | null | undefined;
    const model = typeof pick?.model === "string" ? pick.model : undefined;
    const bot = refOf(input);
    if (bot !== undefined) return { kind: "bot.settings", bot, target: "Models", summary: `Set its ${part} to ${pick === null ? "follow the workspace's" : `run on ${model ?? "Auto"}`}` };
    return workspace(`Set ${part} to ${model ?? "Auto"}`, "AI");
  },
  ai_setup_set: async (_tx, input) => workspace(input.setup === null ? "Turned the recommended setup off" : `Turned on the recommended setup ${str(input.setup) ?? ""}`.trim(), "AI"),
  ai_model_set: async (_tx, input) => workspace(`Switched ${str(input.model) ?? "a model"}${input.fast === true ? " (fast)" : ""} ${input.enabled === true ? "on" : "off"}`, "AI"),
  ai_model_add: async (_tx, input) => workspace(`Added the model ID ${str(input.model) ?? ""}`.trim(), "AI"),
  ai_model_remove: async (_tx, input) => workspace(`Removed the model ID ${str(input.model) ?? ""}`.trim(), "AI"),
  ai_connection_add: async (_tx, input) => ({ ...connection(true, `the model endpoint ${str(input.name)?.trim() ?? ""}`.trim()), did: tested }),
  ai_connection_set: async (tx, input) => {
    const { name, endpoint } = await endpointOf(tx, input);
    const to = str(input.name)?.trim();
    const what = [
      ...(input.address === undefined ? [] : ["address"]),
      ...(input.sealed === undefined && input.noKey !== true ? [] : ["key"]),
      ...(to === undefined || to === name ? [] : [`name to ${to}`]),
    ];
    return { ...workspace(`Changed ${endpoint}${what.length === 0 ? "" : `'s ${what.join(" and ")}`}`, "AI"), did: tested };
  },
  ai_connection_test: async (tx, input) => ({ ...workspace(`Updated the models of ${(await endpointOf(tx, input)).endpoint}`, "AI"), did: tested }),
  ai_connection_remove: async (tx, input) => connection(false, (await endpointOf(tx, input)).endpoint),
  ai_connection_model_add: async (tx, input) => ({ ...workspace(`Added the model ID ${str(input.id) ?? ""} to ${(await endpointOf(tx, input)).endpoint}`, "AI"), did: tested }),
  ai_connection_model_set: async (tx, input) => {
    const model = `${str(input.id) ?? "a model"} on ${(await endpointOf(tx, input)).endpoint}`;
    return workspace(typeof input.enabled === "boolean" ? `Switched ${model} ${input.enabled ? "on" : "off"}` : `Changed the ${input.context === undefined ? "levels" : "context size"} of ${model}`, "AI");
  },
  ai_connection_model_remove: async (tx, input) => workspace(`Removed the model ID ${str(input.id) ?? ""} from ${(await endpointOf(tx, input)).endpoint}`, "AI"),
  tool_options_set: async (_tx, input) => ({ ...workspace(`Changed the flags and variables of ${codingToolName(str(input.tool) ?? "")}`, "AI"), did: tested }),
  profile_create: async (_tx, input) => workspace(`Added the profile ${str(input.name) ?? ""}`.trim(), "Profiles"),
  profile_update: fixed(workspace("Changed a profile", "Profiles")),
  profile_delete: fixed(workspace("Deleted a profile", "Profiles")),
  profiles_guide_set: fixed(workspace("Changed Which profile for what", "Profiles")),
  browser_retention_set: async (_tx, input) => workspace(`Set screen recordings to stay ${String(input.retentionDays ?? "?")} days`, "Recordings"),
  machine_roles_set: fixed(workspace("Changed what each machine runs", "Machines")),
  phone_set: fixed(workspace("Used a Mac's iPhone", "Machines")),
  machine_remove: async (_tx, input) => workspace(`Removed the machine ${str(input.machineId) ?? ""}`.trim(), "Machines"),
  push_relay_set: fixed(workspace("Changed the phone notifications relay", "Notifications")),
  vault_rotate: fixed(workspace("Made a new vault key", "Vault")),
};

/** Each summary's first word, as "Tried to …" takes it. */
const BASE: Record<string, string> = {
  Archived: "archive",
  Brought: "bring",
  Turned: "turn",
  Set: "set",
  Changed: "change",
  Added: "add",
  Deleted: "delete",
  Removed: "remove",
  Invited: "invite",
  Revoked: "revoke",
  Signed: "sign",
  Connected: "connect",
  Disconnected: "disconnect",
  Paused: "pause",
  Resumed: "resume",
  Made: "make",
  Pressed: "press",
  Approved: "approve",
  Denied: "deny",
  Entered: "enter",
  Left: "leave",
  Switched: "switch",
};

/** "Set Ask me before it acts to Never" → "Tried to set Ask me before it acts to Never" (the hub's `tried`). */
export function tried(summary: string): string {
  const space = summary.indexOf(" ");
  const first = space < 0 ? summary : summary.slice(0, space);
  const base = BASE[first];
  return base === undefined ? `Refused: ${summary}` : `Tried to ${base}${space < 0 ? "" : summary.slice(space)}`;
}

/** The audit area's observer of tool calls. */
export const observer: Observer = {
  tools: Object.keys(PLANS) as ToolName[],
  async plan(call: Call, tool: ToolName, input: unknown): Promise<Observed | undefined> {
    const make = PLANS[tool];
    const planned = make ? await make(call.tx, (input ?? {}) as Input, call.caller, call.clock.now()) : undefined;
    if (!planned) return undefined;
    const { did, ...line } = planned;
    const actor = actorOf(call.caller);
    return {
      ok: async (tx, output) => {
        if (tool === "invite_create") {
          const { invite } = output as InviteCreateOutput;
          line.data = { inviteId: invite.inviteId, createdPersonId: (input as Input).personId === undefined ? invite.person.personId : null };
        }
        if (did === undefined || did((output ?? {}) as Input)) await audit(tx, call.clock, { ...line, actor });
      },
      refused: (tx) => audit(tx, call.clock, { ...line, actor, outcome: "refused", summary: tried(line.summary) }),
    };
  },
};
