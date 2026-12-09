// Which Claude account work runs on (teams step 8, D200), in a person's words: Settings › Accounts › Claude (each person's own
// choice and subscription) and Settings › Hub › Providers › Anthropic (the hub's API key, who may use it, what leads run on) read
// claude_accounts_get and say it the same way. Pure, so the wording is tested without a hub.
import type { ClaudeAccount, ClaudeChoice, ClaudeRunsOn, ClaudeSealedOn, ClaudeTest, PersonClaude, PersonRef, UsageBreaker, UsageStatus } from "../../../shared/contracts";
import type { ClaudeAccountRequest } from "../../../shared/ipc";
import { RUNNER_ID } from "../../../shared/providers";
import { when } from "../live/when";

/** The plain line for someone with nothing to run on, as the brief and spawn_agent say it. */
export const CONNECT = "Connect your Claude to start orders";

/** The steps for a subscription's token, and the token's look, said the same on both pages. */
export const SETUP_TOKEN = "claude setup-token";
export const TOKEN_PLACEHOLDER = "sk-ant-oat01-…";
export const KEY_PLACEHOLDER = "sk-ant-api03-…";
export const CONSOLE_KEYS = "https://console.anthropic.com/settings/keys";

/** An account by whose it is: "the workspace's API key", "your subscription", "Sam Rivera's subscription". */
export function accountWords(account: ClaudeAccount, people: ReadonlyArray<PersonRef>, me?: string): string {
  if (account.kind === "hub") return "the workspace's API key";
  if (account.personId === me) return "your subscription";
  const name = people.find((p) => p.personId === account.personId)?.name;
  return name === undefined ? "a person's subscription" : `${name}'s subscription`;
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The line for nothing to run on, the same on every provider's row. */
export const NOT_CONNECTED = "Not connected.";

/**
 * What some work runs on now, as one line: "Your subscription.", "Each machine's own Claude login.". `noMachine`: the
 * team has no machine of its own (a fleetd cloud team before its first computer), so a machine's login is nothing.
 */
export function runsOnLine(runsOn: ClaudeRunsOn, people: ReadonlyArray<PersonRef>, me?: string, noMachine = false): string {
  switch (runsOn.kind) {
    case "machine_login":
      return noMachine ? NOT_CONNECTED : "Each machine's own Claude login.";
    case "account":
      return `${capital(accountWords(runsOn.account, people, me))}.`;
    case "refused":
      return runsOn.message;
  }
}

/** Someone's account in a list of everyone's: "Own subscription", "Workspace API key", "Nothing to run on". */
export function theirRunsOn(runsOn: ClaudeRunsOn, noMachine = false): string {
  switch (runsOn.kind) {
    case "machine_login":
      return noMachine ? "Not connected" : "Machine's own login";
    case "account":
      return runsOn.account.kind === "hub" ? "Workspace API key" : "Own subscription";
    case "refused":
      return "Nothing to run on";
  }
}

/** The radio a person's choice shows: what they picked, else what the default lands on now. */
export function shownChoice(me: Pick<PersonClaude, "choice" | "runsOn">): ClaudeChoice | undefined {
  if (me.choice !== undefined) return me.choice;
  if (me.runsOn.kind !== "account") return undefined;
  return me.runsOn.account.kind === "hub" ? "hub_api" : "subscription";
}

/**
 * Whether a provider's row shows Runs on, the same rule on every provider's (Claude's, Google's, OpenAI's): the person
 * may use the workspace's key; or none is saved yet and they will once one is (they administer the workspace, or its
 * members may use it), so the switch is there before the key; or they picked the key before it was turned off for them,
 * so they see why it no longer runs.
 */
export function offersHubApi(me: Pick<PersonClaude, "choice" | "mayUseHubApi">, keySaved: boolean, membersUseHubApi: boolean, administers: boolean): boolean {
  return me.mayUseHubApi || me.choice === "hub_api" || (!keySaved && (membersUseHubApi || administers));
}

/** The workspace's key is picked but none is saved yet: its agents on the provider wait for one. */
export const waitsForKey = (me: Pick<PersonClaude, "choice" | "runsOn">, keySaved: boolean): boolean => !keySaved && shownChoice(me) === "hub_api";

/** A place a secret is kept or tried, as the person reads it: the hosted runner's machine is fleetd's computers. */
const placeName = (machineId: string): string => (machineId === RUNNER_ID ? "fleetd's computers" : machineId);

/** Where a secret is, never what: "Sealed on buildbox and devbox." */
export function sealedLine(sealedOn: ReadonlyArray<ClaudeSealedOn>): string {
  const names = sealedOn.map((s) => placeName(s.machineId)).sort();
  if (names.length === 0) return "Stored encrypted on no machine yet.";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `Stored encrypted on ${list ?? ""}.`;
}

/** A Test's verdict: "Worked on devbox, today 14:02." or claude's own words, the secret masked by the node. */
export function testLine(test: ClaudeTest, nowMs: number): { ok: boolean; text: string } {
  const at = when(test.at, nowMs);
  if (test.ok) return { ok: true, text: `Worked on ${placeName(test.machineId)}, ${at}.` };
  const said = (test.error ?? "Claude failed without saying why").trim().replace(/\.$/u, "");
  return { ok: false, text: `Failed on ${placeName(test.machineId)}, ${at}: ${said}.` };
}

/**
 * The key the app seals a machine's secrets to: its node's, unless it is the agents' Mac (D298), which takes no secret
 * of any kind (a Claude account, an API key, 1Password, an MCP server's, a project's, a browser fill).
 */
export const boxOf = (m: { boxPubKey?: unknown; agentsMac?: boolean | undefined } | undefined): string | undefined =>
  m !== undefined && typeof m.boxPubKey === "string" && m.agentsMac !== true ? m.boxPubKey : undefined;

/** The box keys a Claude secret is sealed to: every machine whose node has one, the agents' Mac never. */
export const boxesOf = (machines: Readonly<Record<string, { machineId: string; boxPubKey?: unknown; agentsMac?: boolean | undefined }>>): ClaudeAccountRequest["boxes"] =>
  Object.values(machines)
    .flatMap((m) => {
      const box = boxOf(m);
      return box === undefined ? [] : [{ machineId: m.machineId, boxPubKey: box }];
    })
    .sort((a, b) => a.machineId.localeCompare(b.machineId));

/** A usage pause on one machine, in words, with the machine Resume lifts it on. */
export type Pause = { readonly machineId: string; readonly line: string };

/** " until today 15:00: usage limit reached": when an open breaker lifts and why, as the hub said it. */
const pausedFor = (breaker: UsageBreaker, nowMs: number): string => {
  const until = breaker.until ?? breaker.checkAt;
  const time = until === undefined ? "" : ` until ${when(until, nowMs)}`;
  const why = breaker.message === undefined ? "" : `: ${breaker.message.trim().replace(/\.$/u, "")}`;
  return `${time}${why}`;
};

/** One account's usage pauses, a line per machine: "Paused on devbox until today 15:00: usage limit reached." */
export function accountPauses(account: ClaudeAccount, usage: ReadonlyArray<UsageStatus>, nowMs: number): Pause[] {
  const key = (a: ClaudeAccount) => (a.kind === "hub" ? "hub" : a.personId);
  return usage.flatMap((m) =>
    (m.accounts ?? [])
      .filter((a) => key(a.account) === key(account) && a.breaker.state === "open")
      .map((a) => ({ machineId: m.machineId, line: `Paused on ${placeName(m.machineId)}${pausedFor(a.breaker, nowMs)}.` })),
  );
}

/**
 * A machine's usage pause, as its page says it: "Agents here are paused until today 15:00: usage limit reached." Its
 * own Claude login's, else the first account's paused there, with how many more are; Resume lifts every one of them.
 * Null while nothing there is paused.
 */
export function machinePause(status: UsageStatus | undefined, nowMs: number): string | null {
  if (status === undefined) return null;
  const open = [status.breaker, ...(status.accounts ?? []).map((a) => a.breaker)].filter((b) => b.state === "open");
  const first = open[0];
  if (first === undefined) return null;
  const more = open.length - 1;
  const said = pausedFor(first.message === undefined ? { ...first, message: "Claude usage limit" } : first, nowMs);
  return `Agents here are paused${said}.${more === 0 ? "" : ` ${String(more)} more ${more === 1 ? "login is" : "logins are"} paused here too.`}`;
}
