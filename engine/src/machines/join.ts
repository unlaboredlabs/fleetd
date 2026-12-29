// machine_join, machine_claude_login and machine_antigravity_login (the hub's hub/machine_setup/tools.ts, with its words): an owner's or
// admin's device only, as everything on the Hub pages of the app's Settings.
//
// The hub mints a join code by opening its own database file from the CLI's code, and reads its address from its
// home's settings: here the code is a row of the caller's team, made in the call's transaction, and the address is
// the team's own. The hub reaches a machine's node through the link it holds in memory: here through whichever
// instance holds it (src/link).
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_ANTIGRAVITY_LOGIN, CAP_CLAUDE_LOGIN, type NodeActionResult } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { isoMs } from "fleetd/hub/store/time";
import { CLAUDE_SIGNIN_NEEDS_CREDITS, type ClaudeSeal } from "fleetd/contracts";
import { checkSeals } from "fleetd/hub/claude_accounts/setup";
import { allowsEverywhere, type Call, type Caller, isHuman, type Outside, outside, type Tool } from "../area.ts";
import type { Out } from "../vault/claude_tools.ts";
import { anotherMac, createEnrollToken, links, machine, machineIds, machineLink } from "../link/area.ts";
import { noCreditsSignIn } from "../plugs/words.ts";
import { signedIn } from "./agy_checked.ts";

/** Adding a machine enrolls it, so it takes a person with Admin on every machine. */
export function admin(caller: Caller): void {
  if (allowsEverywhere(caller, "admin") && isHuman(caller)) return;
  throw new ToolError(
    "forbidden",
    "Adding and removing machines is for the workspace's owners and admins, from their own device.",
    isHuman(caller) ? "Ask an owner of the workspace to make you an admin, then sign in again." : "Use an Admin key for all machines (`--machines '*'`).",
  );
}

/** Quoted for the shell only when it needs it (the hub's cli/pair.ts `q`). */
export function q(value: string): string {
  return value !== "" && /^[A-Za-z0-9_/.,:@%+=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** The one line that installs fleetd on a computer and joins it to the team at `hub`: under `machineId`, or with none under the computer's own name. The
 * one-time code goes in FLEETD_JOIN_CODE, out of the arguments any user on the machine can list. */
const joinLine = (hub: string, code: string, machineId: string | undefined) =>
  `curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=${q(code)} sh -s -- --join ${q(hub)}${machineId === undefined ? "" : ` --machine-id ${q(machineId)}`}`;

export const machineJoin: Tool<"machine_join"> = async ({ tx, team, caller, clock, service }: Call, input) => {
  admin(caller);
  // Only the service enrolls the team's hosted machine, and a hello with any other
  // code as it is refused (src/link/enrol.ts).
  if (input.machineId === RUNNER_ID) {
    throw new ToolError(
      "invalid",
      "fleetd's computers are the service's own, not a computer of the workspace's: no computer joins as them.",
      "Nothing to run: they start by themselves while a provider is connected, and join again by themselves if their key stops working.",
    );
  }
  const mac = input.mac === true;
  const hub = await service.hubUrl(team);
  const minted = await createEnrollToken(tx, clock as Clock, input.machineId, false, mac);
  const expiresAt = isoMs(minted.expiresMs);
  const on = input.machineId ?? (mac ? "the Mac" : "the computer to add");
  const as = input.machineId === undefined ? " under its own name" : "";
  // One agents' Mac: a second joins as a machine that offers to be it (src/link/rows.ts `welcome`).
  const second = mac && (await anotherMac(tx, input.machineId ?? "")) ? " The workspace has an agents' Mac already, so this one joins without that role: remove the old one, then machine_roles_set with macTool: true makes this one it." : "";
  return {
    next: mac
      ? `Paste the line in Terminal on ${on}, logged in at its screen (an admin's account is fine): it installs fleetd and joins as the agents' Mac${as}. The code works once, until ${expiresAt}; the Mac must reach the workspace at ${hub}, and needs no claude.${second}`
      : `Run the line on ${on}: it installs fleetd and joins${as}. The code works once, until ${expiresAt}; the machine must reach the workspace at ${hub}.`,
    ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
    hubUrl: hub,
    code: minted.token,
    expiresAt,
    // The hub pins a Mac to its own build (`--version`); the service is no fleetd build, so the Mac takes the newest.
    line: joinLine(hub, minted.token, input.machineId) + (input.rejoin === true ? " --rejoin" : "") + (mac ? " --mac" : ""),
  };
};

/** `Fix: ` and what follows, apart from what went wrong. */
function splitFix(message: string): [string, string | undefined] {
  const at = message.lastIndexOf("Fix: ");
  return at < 0 ? [message.trim(), undefined] : [message.slice(0, at).trimEnd(), message.slice(at + 5).trim()];
}

// The code passes through to the node and nowhere else: no log, no event. What claude gets for it stays on the
// machine. It waits on the machine, so it holds no transaction meanwhile.
export const machineClaudeLogin: Outside<"machine_claude_login"> = outside<"machine_claude_login">(async (out, input) => {
  const { team, caller, service } = out;
  admin(caller);
  const m = input.machineId;
  if (m === RUNNER_ID) return hostedClaudeLogin(out, input.code);
  const [known, link] = await service.db.transaction(team, async (tx) => [await machine(tx, m), await machineLink(tx, m)] as const);
  if (known === undefined) throw new ToolError("not_found", `${m} is not one of this workspace's machines.`);
  const code = input.code?.trim();
  if (code === "") throw new ToolError("invalid", "The code is empty: paste the one the sign-in page shows.");
  let answer: NodeActionResult;
  try {
    if (!link?.linked || !link.capabilities.includes(CAP_CLAUDE_LOGIN)) {
      throw new Error(`${m} isn't connected, or its fleetd is too old to log claude in from here. Fix: update its fleetd, or run claude auth login on ${m}`);
    }
    const action = code === undefined ? { action: "claude_login" } : { action: "claude_login_code", code };
    answer = (await links(service).request(team, m, { t: "node_action", id: "", ...action })) as unknown as NodeActionResult;
  } catch (e) {
    const [message, fix] = splitFix(e instanceof Error ? e.message : String(e));
    throw new ToolError("failed", message, fix);
  }
  if (!answer.ok) {
    const [message, fix] = splitFix(answer.message);
    throw new ToolError("failed", message, code === undefined ? (fix ?? `Check that claude runs on ${m}, then try again.`) : "Start the login again: each sign-in page's code works once.");
  }
  if (answer.login_url !== undefined && code === undefined) {
    return {
      next: `Open loginUrl and sign in; then call machine_claude_login again with machineId ${m} and the code the page shows. The login waits 10 minutes.`,
      machineId: m,
      loginUrl: answer.login_url,
      message: answer.message,
    };
  }
  return { next: `claude on ${m} is logged in: its sessions can start.`, machineId: m, loggedIn: true, message: answer.message };
});

/** How long the workspace waits for Sign in with Claude on fleetd's computers to print its page (a computer made, then
 * claude, and the link's way back), and to take its code. */
export const HOSTED_CLAUDE_LOGIN_SEC = 150;
export const HOSTED_CLAUDE_CODE_SEC = 100;

/**
 * Sign in with Claude on fleetd's computers, for `person`: Claude Code's `claude setup-token` runs on a computer of its
 * own. Without `code` it answers claude.ai's page; with it, the token it printed sealed to each machine that takes
 * secrets, as the app seals a pasted one, for the caller to keep as claude_subscription_set keeps it. The code passes
 * to that computer and nowhere else; the token leaves it only sealed. machine_claude_login's and claude_signin's
 * (src/vault/claude_tools.ts).
 */
export async function hostedClaudeSignin(
  { team, service }: Out,
  person: string,
  code: string | undefined,
): Promise<{ loginUrl: string; message: string } | { seals: ClaudeSeal[]; message: string }> {
  const link = await service.db.transaction(team, (tx) => machineLink(tx, RUNNER_ID));
  if (!link?.linked || !link.capabilities.includes(CAP_CLAUDE_LOGIN)) {
    throw new ToolError("machine_offline", "fleetd's computers aren't connected right now.", "Try again in a minute.");
  }
  // The machines a pasted token is sealed to, as the app picks them: each with a box key, never the agents' Mac.
  const boxes =
    code === undefined
      ? []
      : await service.db.transaction(team, async (tx) =>
          (await Promise.all((await machineIds(tx)).map((id) => machine(tx, id)))).flatMap((x) =>
            x && typeof x.boxPubKey === "string" && x.agentsMac !== true ? [{ machineId: x.machineId, boxPubKey: x.boxPubKey }] : [],
          ),
        );
  const action = code === undefined ? { action: "claude_login", person } : { action: "claude_login_code", person, code, boxes };
  let answer: NodeActionResult & { seals?: ClaudeSeal[] };
  try {
    answer = (await links(service).request(team, RUNNER_ID, { t: "node_action", id: "", ...action }, { waitSec: code === undefined ? HOSTED_CLAUDE_LOGIN_SEC : HOSTED_CLAUDE_CODE_SEC })) as never;
  } catch (e) {
    throw new ToolError("failed", e instanceof Error ? e.message : String(e), "Try again in a minute.");
  }
  if (!answer.ok) {
    if (code === undefined && answer.reason === CLAUDE_SIGNIN_NEEDS_CREDITS) {
      throw new ToolError("failed", noCreditsSignIn(), undefined, answer.reason);
    }
    const fix = /try again/i.test(answer.message) ? undefined : code === undefined ? "Try again in a minute." : "Try again: each sign-in page's code works once.";
    throw new ToolError("failed", answer.message, fix);
  }
  if (code !== undefined) return { seals: checkSeals(answer.seals ?? []), message: answer.message };
  if (answer.login_url === undefined) throw new ToolError("failed", "fleetd's computers didn't start the sign-in.", "Try again in a minute.");
  return { loginUrl: answer.login_url, message: answer.message };
}

/** machine_claude_login on fleetd's computers: Sign in with Claude, its token kept as the caller's own subscription. */
async function hostedClaudeLogin(out: Out, raw: string | undefined) {
  const person = isHuman(out.caller) ? out.caller.person?.personId : undefined;
  if (person === undefined) throw new ToolError("forbidden", "Sign in with Claude connects a person's own subscription: sign in to fleetd first.");
  const code = raw?.trim();
  if (code === "") throw new ToolError("invalid", "The code is empty: paste the one claude.ai shows.");
  const answer = await hostedClaudeSignin(out, person, code);
  if ("loginUrl" in answer) {
    return {
      next: `Open loginUrl and sign in to Claude; then call machine_claude_login again with machineId ${RUNNER_ID} and the code the page shows. The sign-in waits 10 minutes.`,
      machineId: RUNNER_ID,
      loginUrl: answer.loginUrl,
      message: answer.message,
    };
  }
  // Read when used: the vault's tools import the machines' area, which imports this.
  const { connectSubscription } = await import("../vault/claude_tools.ts");
  const saved = await connectSubscription(out, answer.seals);
  return { next: `${saved.next} Your Claude subscription is connected: your work on fleetd's computers runs on it.`, machineId: RUNNER_ID, loggedIn: true, message: answer.message };
}

/** How long the hub waits for a machine's Antigravity sign-in to start (it may install agy first), and for its code. */
export const ANTIGRAVITY_LOGIN_SEC = 600;
export const ANTIGRAVITY_CODE_SEC = 90;

// As machine_claude_login: the code passes through to the machine and nowhere else. On fleetd's computers (`hosted`)
// the sign-in runs on a computer of its own and is kept per person.
export const machineAntigravityLogin: Outside<"machine_antigravity_login"> = outside<"machine_antigravity_login">(async ({ team, caller, service }, input) => {
  admin(caller);
  const m = input.machineId;
  const [known, link] = await service.db.transaction(team, async (tx) => [await machine(tx, m), await machineLink(tx, m)] as const);
  if (known === undefined) throw new ToolError("not_found", `${m} is not one of this workspace's machines.`);
  const code = input.code?.trim();
  if (code === "") throw new ToolError("invalid", "The code is empty: paste the one the sign-in page shows.");
  let answer: NodeActionResult;
  try {
    if (!link?.linked || !link.capabilities.includes(CAP_ANTIGRAVITY_LOGIN)) {
      throw new Error(`${m} isn't connected, or its fleetd is too old to sign Antigravity in from here. Fix: update its fleetd, or run agy acp --login on ${m}`);
    }
    // On fleetd's computers the sign-in is the asking person's own: their work runs on it.
    const person = m === RUNNER_ID && isHuman(caller) ? caller.person?.personId : undefined;
    if (m === RUNNER_ID && person === undefined) throw new Error("A Google sign-in on fleetd's computers is a person's own: sign in to fleetd first");
    const who = person !== undefined ? { person } : {};
    const action = code === undefined ? { action: "antigravity_login", ...who } : { action: "antigravity_login_code", code, ...who };
    answer = (await links(service).request(team, m, { t: "node_action", id: "", ...action }, { waitSec: code === undefined ? ANTIGRAVITY_LOGIN_SEC : ANTIGRAVITY_CODE_SEC })) as unknown as NodeActionResult;
  } catch (e) {
    const [message, fix] = splitFix(e instanceof Error ? e.message : String(e));
    throw new ToolError("failed", message, fix);
  }
  if (!answer.ok) {
    throw new ToolError("failed", answer.message, code === undefined ? "Try again in a minute." : "Try again: each sign-in page's code works once.");
  }
  if (answer.login_url !== undefined && code === undefined) {
    return {
      next: `Open loginUrl and sign in with Google; then call machine_antigravity_login again with machineId ${m} and the code the page shows. The sign-in waits 10 minutes.`,
      machineId: m,
      loginUrl: answer.login_url,
      message: answer.message,
    };
  }
  if (answer.signed_in !== undefined) signedIn(service, team, m, answer.signed_in);
  return { next: `Antigravity on ${m} is signed in: its agents on Antigravity can start.`, machineId: m, ...(answer.signed_in !== undefined ? { signedIn: answer.signed_in } : {}), message: answer.message };
});
