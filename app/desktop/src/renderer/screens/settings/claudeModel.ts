// Which Claude account work runs on (teams step 8, D200), in a person's words: Settings › AI's Claude row (a person's
// own plan, the workspace's API key, who may use it, what leads run on) reads claude_accounts_get and says it so. Pure,
// so the wording is tested without a hub.
import type { ClaudeAccount, ClaudeAccountRow, ClaudeRunsOn, ClaudeSealedOn, ClaudeTest, PersonRef, UsageBreaker, UsageStatus } from "../../../shared/contracts";
import type { ClaudeAccountRequest } from "../../../shared/ipc";
import { RUNNER_ID } from "../../../shared/providers";
import { when } from "../live/when";

/** The steps for a subscription's token, and the token's look, said the same on both pages. */
export const SETUP_TOKEN = "claude setup-token";
export const TOKEN_PLACEHOLDER = "sk-ant-oat01-…";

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

/** A place a secret is kept or tried, as the person reads it: the hosted runner's machine is fleetd's computers. */
const placeName = (machineId: string): string => (machineId === RUNNER_ID ? "fleetd's computers" : machineId);

export function roomWords(row: Pick<ClaudeAccountRow, "room" | "limited" | "limitedUntil">, nowMs: number): string {
  if (row.limitedUntil !== undefined) return Date.parse(row.limitedUntil) > nowMs ? `At its limit until ${when(row.limitedUntil, nowMs)}` : "Usage not reported";
  if (row.limited) return "At its limit";
  return row.room === undefined ? "Usage not reported" : `${String(row.room)}% left`;
}

/** Where a secret is, never what: "Sealed on buildbox and devbox." */
export function sealedLine(sealedOn: ReadonlyArray<ClaudeSealedOn>): string {
  const names = sealedOn.map((s) => placeName(s.machineId)).sort();
  if (names.length === 0) return "Stored encrypted on no machine yet.";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `Stored encrypted on ${list ?? ""}.`;
}

/** A Test's verdict: "Worked on devbox, today 14:02." or claude's own words, the secret masked by the node. */
/** An older node's words for an https endpoint whose server speaks no TLS (Bun's "EPROTO: The TLS handshake failed"). */
const NO_TLS = /^(https:\/\/\S+?) didn't answer: (?:EPROTO\b|.*TLS handshake failed)/iu;

/** What a Test said, in plain words when it was an https endpoint that speaks plain http: newer nodes say it so
 * themselves (fleetd/src/shared/model_endpoint.ts tlsMismatch), an older one said Bun's error. */
function plainer(said: string): string {
  const base = NO_TLS.exec(said)?.[1];
  if (base === undefined) return said;
  let port: string;
  try {
    port = new URL(base).port || "443";
  } catch {
    return said;
  }
  return `This server doesn't speak https on port ${port}. If it's on your own network, try ${base.replace(/^https:/iu, "http:")} instead`;
}

export function testLine(test: ClaudeTest, nowMs: number): { ok: boolean; text: string } {
  const at = when(test.at, nowMs);
  if (test.ok) return { ok: true, text: `Worked on ${placeName(test.machineId)}, ${at}.` };
  const said = plainer((test.error ?? "Claude failed without saying why").trim().replace(/\.$/u, ""));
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

/**
 * One account's usage pauses, a line per machine: "Paused on devbox until today 15:00: usage limit reached." The
 * workspace key's stop (no credit, refused) is no pause: its failed test already says it, and Resume would only fail again.
 */
export function accountPauses(account: ClaudeAccount, usage: ReadonlyArray<UsageStatus>, nowMs: number): Pause[] {
  const key = (a: ClaudeAccount) => (a.kind === "hub" ? "hub" : (a.accountId ?? a.personId));
  return usage.flatMap((m) =>
    (m.accounts ?? [])
      .filter((a) => key(a.account) === key(account) && a.breaker.state === "open" && !(account.kind === "hub" && a.breaker.stop !== undefined))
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
