// `fleetd init`'s guided setup: a checklist of steps, each a question at a
// terminal or its default without one (or with --yes). Ported: a worker joining a hub (`--join … --code …`, the line
// `fleetd pair --worker` prints) and a joined worker run again, which keeps its enrolment and repairs what it runs.
// The hub's own setup (where it listens, its logins, workers, a first project, the app) is listed in PORT_MAP.md.
import { isIP } from "node:net";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NotImplemented } from "../../shared/errors.ts";
import { fleetdDir } from "../../shared/home.ts";
import { notingClaude } from "../../shared/installed.ts";
import { COMPANY, type Company } from "../../../../app/desktop/src/shared/companies.ts";
import { type GitIdentity, isMachineId, parseGitIdentity, type SetupState } from "../common.ts";
import { localHostName, machineIdFromHost } from "../project.ts";
import * as tty from "../tty.ts";
import { browserStep } from "./browser_step.ts";
import { Checklist } from "./checklist.ts";
import { claudeLogin } from "./claude_login.ts";
import { ensureGh } from "./gh_join.ts";
import * as antigravity from "../../node/runner/antigravity.ts";
import { ensureCodex } from "../../node/runner/codex_install.ts";
import { ensure as ensureGrok } from "../../node/runner/grok_install.ts";
import { JOIN_USES_ALL, JOIN_USES_FILE, type JoinUses, joinUsesOf } from "../../shared/node_link.ts";
import { type AsAdmin, asOwner, companyKey, companySignIn, ownEndpoint, signIn } from "./connect_steps.ts";
import { type Added, candidates, Stop, join as joinHubAs, localArgs, newJoinLine } from "./machine.ts";
import { keepAnswer } from "./answers.ts";
import { setupRows } from "../../node/agents_mac/rows.ts";
import { CLAUDE_INSTALL, CLAUDE_TESTED, loginCommand, loginStatusCommand } from "./machine_plan.ts";
import { capture, localDirs, release } from "./shared.ts";
import { attachedArgv, runSsh } from "./ssh.ts";
import { q } from "./units.ts";

const AGAIN = "Run fleetd init to continue; it keeps what's done.";
/** A join that stopped before it enrolled: a plain `fleetd init` would ask what this machine is, as on a new one. */
const JOIN_AGAIN = "Then run the join command its fix names: a plain fleetd init doesn't keep the workspace or the code.";

export type InitOptions = {
  home: string;
  previous?: SetupState;
  listen?: string;
  url?: string;
  identity?: GitIdentity;
  withService: boolean;
  yes: boolean;
  join?: [string, string];
  machineId?: string;
  rejoin: boolean;
  mac: boolean;
  claudeConfigDir?: string;
  step?: string;
};

/** The person pressed Esc or Ctrl-C at a prompt. */
export class Stopped extends Error {}

/**
 * Prompts, one at a time. Without a terminal (or with --yes) each answers its default; so does one whose terminal
 * can't be read, and the prompts after it.
 */
export class Ui {
  constructor(public interactive: boolean) {}
  /** A prompt's answer; its fallback when the terminal can't be read, Stopped when the person cancels. */
  private async ask<T>(list: Checklist, fallback: T, prompt: () => Promise<T>): Promise<T> {
    if (!this.interactive) return fallback;
    list.stopSpinner();
    try {
      return await prompt();
    } catch (error) {
      if (!(error instanceof tty.NoTerminal)) throw new Stopped();
      this.interactive = false;
      process.stderr.write("\n");
      return fallback;
    } finally {
      list.prompted();
    }
  }
  confirm(list: Checklist, prompt: string, fallback: boolean): Promise<boolean> {
    return this.ask(list, fallback, () => tty.confirm(prompt, fallback));
  }
  /** Whether to run something interactive now (a login): only when a person is at the terminal and says yes. */
  offerToRun(list: Checklist, prompt: string): Promise<boolean> {
    return this.ask(list, false, () => tty.confirm(prompt, true));
  }
  input(list: Checklist, prompt: string, fallback: string, placeholder: string, check: (s: string) => string | undefined): Promise<string> {
    return this.ask(list, fallback, async () => {
      const answer = await tty.input(prompt, {
        ...(fallback !== "" ? { initial: fallback } : placeholder !== "" ? { placeholder } : {}),
        validate: (s) => check(s.trim()),
      });
      return answer.trim();
    });
  }
  /** A line typed at the terminal, trimmed; undefined when the input ends (Ctrl-D) or nobody is at the terminal. */
  line(list: Checklist, prompt: string, hint: string): Promise<string | undefined> {
    return this.ask<string | undefined>(list, undefined, async () => (await tty.ask(prompt, hint))?.trim());
  }
  /** `line`, unless `ended` answers true first (a login that finished in its browser): then "ended". */
  lineUntil(list: Checklist, prompt: string, hint: string, ended: () => Promise<boolean>): Promise<string | undefined | "ended"> {
    return this.ask<string | undefined | "ended">(list, undefined, async () => {
      const got = await tty.askUntil(prompt, hint, ended);
      return got.ended ? "ended" : got.typed?.trim();
    });
  }
  /** A secret typed with no echo; empty when nobody is at the terminal. */
  secret(list: Checklist, prompt: string): Promise<string> {
    return this.ask(list, "", async () => {
      const typed = await tty.readHidden(prompt);
      if (typed === undefined) throw new Stopped();
      return typed;
    });
  }
  /** `secret`, unless `ended` answers true first (a login that finished in its browser): then "ended". undefined when the input ends (Ctrl-D) or nobody is at the terminal. */
  secretUntil(list: Checklist, prompt: string, ended: () => Promise<boolean>): Promise<string | undefined | "ended"> {
    return this.ask<string | undefined | "ended">(list, undefined, async () => {
      const got = await tty.readHiddenUntil(prompt, ended);
      return got.ended ? "ended" : got.typed?.trim();
    });
  }
  multi<T>(list: Checklist, prompt: string, items: [T, string, string][], fallback: T[]): Promise<T[]> {
    return this.ask(list, fallback, () => tty.multiselect(prompt, items.map(([value, label, hint]) => ({ value, label, hint })), fallback));
  }
  select<T>(list: Checklist, prompt: string, items: [T, string, string][], fallback: T): Promise<T> {
    const initial = Math.max(0, items.findIndex(([v]) => v === fallback));
    return this.ask(list, fallback, () => tty.select(prompt, items.map(([value, label, hint]) => ({ value, label, hint })), initial));
  }
}

/** `why. Fix: what` split; a problem without a fix is its own fix, the same text (callers compare them). */
export function splitFix(problem: string): [string, string] {
  // A failed step's Fix starts a line of its own, after the step's output.
  const at = /\s+Fix: /.exec(problem);
  if (at !== null) {
    return [problem.slice(0, at.index).trim().replace(/\.+$/, ""), problem.slice(at.index + at[0].length).trim().replace(/\.+$/, "")];
  }
  const said = problem.trim().replace(/\.+$/, "");
  return [said, said];
}

// ---- what this machine is ----

export type InitRole = "hub" | "ask" | "join" | "repair_worker";

/** `joined`: (hub URL, machine id) of an enrolled node here; `join`: what --join/--machine-id name. */
export function initRole(hubSetup: boolean, joined: [string, string] | undefined, join: [string, string | undefined] | undefined, rejoin: boolean): InitRole {
  const same = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
  if (join && joined && !rejoin && same(join[0], joined[0]) && (join[1] === undefined || join[1] === joined[1])) return "repair_worker";
  if (join) return "join";
  if (hubSetup) return "hub";
  return joined ? "repair_worker" : "ask";
}

export type Joined = { hub: string; machineId: string; identity?: GitIdentity; agentsMac?: boolean };

/** The commit identity in a node unit `machine add` wrote (systemd or launchd); undefined for any other file. */
export function nodeUnitFacts(fileName: string, text: string): { identity?: GitIdentity } | undefined {
  if (fileName !== "fleetd-node.service" && fileName !== "sh.fleetd.node.plist") return undefined;
  const value = (key: string): string | undefined => {
    for (const line of text.split("\n")) {
      if (!line.startsWith("Environment=")) continue;
      const body = line.slice(12).replace(/^"+|"+$/g, "");
      if (body.startsWith(`${key}=`)) return body.slice(key.length + 1).replaceAll('\\"', '"').replaceAll("%%", "%");
    }
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.trim() === `<key>${key}</key>`);
    const next = at < 0 ? undefined : lines[at + 1]?.trim();
    if (next?.startsWith("<string>") && next.endsWith("</string>")) {
      return next.slice(8, -9).replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    }
    return undefined;
  };
  const [name, email] = [value("GIT_AUTHOR_NAME"), value("GIT_AUTHOR_EMAIL")];
  return name !== undefined && email !== undefined ? { identity: { name, email } } : {};
}

/** The node `fleetd init --join` set up here, if it is enrolled: from its node.json and its unit. */
export function joinedHere(): Joined | undefined {
  let node: any;
  try {
    node = JSON.parse(readFileSync(join(fleetdDir(), "node", "node.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (node?.enrolled !== true || typeof node.hub !== "string" || typeof node.machineId !== "string") return undefined;
  const dirs = localDirs();
  let identity: GitIdentity | undefined;
  for (const dir of [`${dirs.configHome.replace(/\/+$/, "")}/systemd/user`, `${dirs.home.replace(/\/+$/, "")}/Library/LaunchAgents`]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const name of names) {
      let text: string;
      try {
        text = readFileSync(join(dir, name), "utf8");
      } catch {
        continue;
      }
      const facts = nodeUnitFacts(name, text);
      if (facts !== undefined) {
        identity = facts.identity;
        break;
      }
    }
    if (identity !== undefined) break;
  }
  return { hub: node.hub, machineId: node.machineId, ...(identity ? { identity } : {}), ...(node.agentsMac === true ? { agentsMac: true } : {}) };
}

// ---- the run ----

export async function run(opts: InitOptions, interactive: boolean): Promise<number> {
  const ui = new Ui(interactive);
  const list = new Checklist();
  if (list.rich) tty.intro("fleetd init");
  try {
    return await steps(opts, ui, list);
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    list.stopSpinner();
    process.stderr.write(`${list.rich ? "   " : ""}${AGAIN}\n`);
    return 130;
  }
}

async function steps(opts: InitOptions, ui: Ui, list: Checklist): Promise<number> {
  const joined = joinedHere();
  const role = initRole(
    opts.previous !== undefined,
    joined ? [joined.hub, joined.machineId] : undefined,
    opts.join ? [opts.join[0], opts.machineId] : undefined,
    opts.rejoin,
  );
  if (role === "repair_worker" && joined) {
    list.setSections(1);
    return repairWorker(opts, ui, list, joined);
  }
  if (role === "join") {
    list.setSections(2);
    return joinHub(opts, ui, list);
  }
  list.setSections(4);
  list.sectionHeader("This machine");
  // A new machine is the workspace, asked nothing: a worker joins with the line Add machine prints (--join), which
  // never comes here.
  return (await import("./hub_wizard.ts")).hubSteps(opts, ui, list);
}

type PastedJoin = { hub: string; code: string; machineId?: string; identity?: GitIdentity };

/** The words of a pasted shell line: single and double quotes, backslash escapes. */
export function shellWords(line: string): string[] | undefined {
  const out: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "\\") {
        if (i + 1 >= line.length) return undefined;
        word = (word ?? "") + line[++i]!;
      } else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\") {
      if (i + 1 >= line.length) return undefined;
      word = (word ?? "") + line[++i];
    } else if (/\s/.test(c)) {
      if (word !== undefined) out.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) out.push(word);
  return out;
}

/** What the line `fleetd pair --worker` prints carries: the hub, the code, the machine's name and the identity. */
export function pastedJoin(line: string): PastedJoin | undefined {
  const words = shellWords(line.trim());
  if (!words) return undefined;
  const after = (flag: string) => {
    const at = words.indexOf(flag);
    return at < 0 ? undefined : words[at + 1];
  };
  // The code in the line's FLEETD_JOIN_CODE=…, or after --code in an older one.
  const code = after("--code") ?? words.find((w) => w.startsWith("FLEETD_JOIN_CODE="))?.slice("FLEETD_JOIN_CODE=".length);
  const hub = after("--join");
  if (hub === undefined || !URL.canParse(hub) || code === undefined) return undefined;
  const machineId = after("--machine-id");
  const idText = after("--git-identity");
  const identity = idText === undefined ? undefined : parseGitIdentity(idText);
  return { hub, code, ...(machineId !== undefined ? { machineId } : {}), ...(identity ? { identity } : {}) };
}

const needed = (s: string) => (s === "" ? "needed" : undefined);

async function joinHub(opts: InitOptions, ui: Ui, list: Checklist): Promise<number> {
  list.sectionHeader("Join a workspace");
  let pasted: PastedJoin | undefined;
  let hub: string;
  let code: string;
  if (opts.join) [hub, code] = opts.join;
  else {
    list.note("On the workspace, run: fleetd pair --worker <name for this machine>, and paste the line it prints here");
    hub = await ui.input(
      list,
      "The line it printed, or the workspace's address",
      "",
      "curl -fsSL https://fleetd.sh | sh -s -- --join … or http://devbox.tailnet.ts.net:4790",
      (s) => (pastedJoin(s) || URL.canParse(s) ? undefined : "the line fleetd pair --worker printed, or the workspace's URL"),
    );
    pasted = pastedJoin(hub);
    if (pasted) [hub, code] = [pasted.hub, pasted.code];
    else code = await ui.input(list, "One-time code", "", "", needed);
  }
  const identity = joinIdentity(opts.identity ?? pasted?.identity, machineGitIdentity(), hub);
  let machineId = opts.machineId ?? pasted?.machineId;
  if (machineId === undefined) {
    const fallback = machineIdFromHost(localHostName());
    machineId =
      opts.join || !ui.interactive
        ? fallback
        : await ui.input(list, "This machine's name in the workspace", fallback, "", (s) =>
            isMachineId(s) ? undefined : "lowercase letters, digits and dashes",
          );
  }
  if (hub.trim() === "" || code.trim() === "") {
    list.failed("join", "needs the workspace's address and a one-time code", `${newJoinLine()}, then run it here`);
    list.outro(list.needsYou(), AGAIN);
    return 1;
  }
  list.sectionHeader("Worker");
  list.start(`Joining ${hub.trim()}`);
  capture();
  let added: Added | undefined;
  try {
    added = await joinHubAs(hub.trim(), { kind: "token", token: code.trim() }, {
      ...localArgs(machineId, opts.withService),
      ...(identity ? { gitIdentity: identity } : {}),
      ...(opts.claudeConfigDir === undefined ? {} : { claudeConfigDir: opts.claudeConfigDir }),
      mac: opts.mac,
    });
  } catch (error) {
    if (!(error instanceof Stop)) {
      release();
      throw error;
    }
    error.print();
  }
  const said = release();
  if (added === undefined) {
    failedWithLog(list, machineId, "could not join", said, "fix the cause above, then run the join line again");
    return workerEnd(list, "", false);
  }
  nodeLine(list, added.machineId, added, `joined ${hub.trim()}`);
  notes(list, said);
  if (opts.mac) {
    if (process.platform === "darwin" && !added.runByHand && ui.interactive) {
      const { grantsCommand } = await import("../../node/agents_mac/grants.ts");
      const { readHealth } = await import("../../node/agents_mac/common.ts");
      const home = added.layout.nodeHome;
      for (const [ask, name] of [["accessibility", "Accessibility"], ["screen_recording", "Screen Recording"], ["screen_capture", "direct screen capture"]] as const) {
        const check = readHealth(home)?.health.checks.find((row) => row.id === ask);
        if (check?.state === "ok") continue;
        if (!(await ui.offerToRun(list, `Ask macOS for ${name}? Approve in Apple Screen Sharing before continuing.`))) break;
        if (await grantsCommand({ home, ask })) break;
      }
    }
    macRows(list, hubNameOf(hub.trim()));
    return workerEnd(list, "This Mac is the agents' Mac now.", true);
  }
  await setUpUses(ui, list, added, keptUses(added.layout.nodeHome));
  if (added.runByHand === undefined) await browserStep(list, added.layout.nodeHome, (prompt) => ui.offerToRun(list, prompt));
  return workerEnd(list, "This machine is a worker now.", true);
}

/** A worker that joined by itself, run again: keeps its enrolment and only checks and repairs what it runs. */
async function repairWorker(opts: InitOptions, ui: Ui, list: Checklist, joined: Joined): Promise<number> {
  list.sectionHeader("Worker");
  if (opts.join) list.note("This machine is already connected to that workspace, so the code is not used (--rejoin connects it again).");
  const title = joined.machineId;
  list.start(`Checking ${title}`);
  capture();
  let added: Added | undefined;
  try {
    const identity = joinIdentity(opts.identity ?? joined.identity, machineGitIdentity(), joined.hub);
    added = await joinHubAs(joined.hub, { kind: "keep" }, {
      ...localArgs(joined.machineId, opts.withService),
      ...(identity ? { gitIdentity: identity } : {}),
      ...(opts.claudeConfigDir === undefined ? {} : { claudeConfigDir: opts.claudeConfigDir }),
      mac: joined.agentsMac === true,
    });
  } catch (error) {
    if (!(error instanceof Stop)) {
      release();
      throw error;
    }
    error.print();
  }
  const said = release();
  if (added === undefined) failedWithLog(list, title, "check stopped", said, "fix the cause above, then run fleetd init again");
  else if (joined.agentsMac === true) {
    // The agents' Mac runs no claude: its node's own checks, as the app's setup window shows them.
    nodeLine(list, title, added, `the agents' Mac of ${joined.hub}`);
    notes(list, said);
    macRows(list, hubNameOf(joined.hub));
    return workerEnd(list, "This Mac is the agents' Mac.", true);
  } else {
    nodeLine(list, title, added, `connected to ${joined.hub}`);
    notes(list, said);
    await setUpUses(ui, list, added, keptUses(added.layout.nodeHome));
    if (added.runByHand === undefined) await browserStep(list, added.layout.nodeHome, (prompt) => ui.offerToRun(list, prompt));
  }
  return workerEnd(list, "This machine is a worker.", true);
}

/** What the workspace this machine joined said it uses (the hub's welcome, kept by node/index.ts); a hub too old to say,
 * or a file that can't be read, leaves the old answer: Claude Code, its login, and gh. */
export function keptUses(nodeHome: string): JoinUses {
  try {
    return joinUsesOf(JSON.parse(readFileSync(join(nodeHome, JOIN_USES_FILE), "utf8"))) ?? JOIN_USES_ALL;
  } catch {
    return JOIN_USES_ALL;
  }
}

export type SetUpDeps = {
  readonly claude: (list: Checklist) => Promise<boolean>;
  readonly findClaude: () => string | undefined;
  readonly codex: () => Promise<string>;
  readonly grok?: () => Promise<string>;
  readonly agy: () => Promise<string>;
  readonly gh: (list: Checklist, offer: (prompt: string) => Promise<boolean>) => Promise<void>;
  readonly workerClaude: typeof workerClaude;
};

const realSetUp: SetUpDeps = {
  claude: (list) => ensureClaude(list),
  findClaude: () => findClaude(),
  codex: () => ensureCodex(),
  agy: () => antigravity.ensure(),
  gh: (list, offer) => ensureGh(list, offer),
  workerClaude,
};

/**
 * What this machine's agents run with, for the models its workspace uses and nothing else: Claude Code and its login
 * only for Claude (and the login only when the workspace seals no Claude account to its machines), Codex for OpenAI,
 * Antigravity for Google, and gh only when a bot's repo is on GitHub. A person who connected only OpenAI isn't sent
 * through Claude Code's login. A company connected later installs its program at its first session (node/sessions).
 */
export async function setUpUses(ui: Ui, list: Checklist, added: Added, uses: JoinUses, deps: SetUpDeps = realSetUp): Promise<void> {
  if (uses.models.includes("claude")) {
    let machine = added;
    if (machine.claude === "") {
      const bin = (await deps.claude(list)) ? deps.findClaude() : undefined;
      machine = bin === undefined ? machine : { ...machine, claude: bin, loggedIn: false };
    }
    if (machine.claude !== "") {
      await deps.workerClaude(ui, list, machine, uses.claudeLogin === true || machine.loggedIn ? undefined : "the workspace's Claude account");
    }
  }
  for (const [company, title, ensure] of [
    ["openai", "Codex for OpenAI's models", deps.codex],
    ["xai", "Grok Build", deps.grok ?? ensureGrok],
    ["google", "Antigravity for Google's models", deps.agy],
  ] as const) {
    if (!uses.models.includes(company)) continue;
    list.start(`Installing ${title}`);
    try {
      const at = await ensure();
      const home = process.env.HOME ?? "";
      list.done(`Installing ${title}`, `at ${home !== "" && at.startsWith(home) ? `~${at.slice(home.length)}` : at}`);
    } catch (error) {
      // Not a failure: the machine's first session that needs it tries again.
      list.warn(title, `${(error as Error).message}; it tries again at the first session that needs it`);
    }
  }
  if (uses.gh) await deps.gh(list, (prompt) => ui.offerToRun(list, prompt));
}

/** Where the machine's claude is, as the join's probe looks for it (machine_plan.ts probeCommand); undefined: none. */
export function findClaude(home = process.env.HOME ?? ""): string | undefined {
  const onPath = Bun.which("claude");
  if (onPath !== null) return onPath;
  return [`${home}/.local/bin/claude`, `${home}/.claude/local/claude`, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"].find((p) => existsSync(p));
}

/** Claude's own installer, at the version fleetd is tested with: true once it ended well. Its output is shown only on a failure. */
async function runClaudeInstall(): Promise<{ readonly ok: boolean; readonly said: string }> {
  const installed = notingClaude();
  const run = Bun.spawn(["sh", "-c", `${CLAUDE_INSTALL} -s ${CLAUDE_TESTED}`], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code === 0) installed();
  return { ok: code === 0, said: `${out}\n${err}`.trim().split("\n").slice(-3).join(" ") };
}

/**
 * Claude Code on a machine joining a workspace that runs Claude, installed by the join itself when it has none: fleetd
 * runs its Claude agents through it. False, with the checklist's line and its fix, when it isn't there afterwards.
 */
export async function ensureClaude(
  list: Checklist,
  deps: { readonly find: () => string | undefined; readonly install: () => Promise<{ readonly ok: boolean; readonly said: string }> } = { find: findClaude, install: runClaudeInstall },
): Promise<boolean> {
  if (deps.find() !== undefined) return true;
  const title = "Installing Claude Code";
  list.start(title);
  const tried = await deps.install();
  if (tried.ok && deps.find() !== undefined) {
    list.done(title, `${CLAUDE_TESTED}: fleetd runs its agents through it`);
    return true;
  }
  list.failed(title, tried.said === "" ? "Claude Code's installer didn't finish" : tried.said, `run ${CLAUDE_INSTALL}, then run fleetd init again`);
  return false;
}

/** This machine's own git user (`git config --global`), when it has both a name and an email. */
export function machineGitIdentity(): GitIdentity | undefined {
  const read = (key: string) => {
    try {
      const out = Bun.spawnSync(["git", "config", "--global", key], { stdout: "pipe", stderr: "ignore" });
      return out.exitCode === 0 ? out.stdout.toString().trim() : "";
    } catch {
      return "";
    }
  };
  const [name, email] = [read("user.name"), read("user.email")];
  return name !== "" && email !== "" ? { name, email } : undefined;
}

/**
 * The commit identity a joining machine's agents get: the one the join line carries (the person's, from their GitHub),
 * else the machine's own git user, else the workspace's name. With none at all the join said to run a fix on "the
 * workspace's machine", which a cloud workspace has none of, and an agent made one up with its own id in it
 * ("fleetd T1 <noreply@anthropic.com>", S3); an id is never part of one.
 */
export function joinIdentity(given: GitIdentity | undefined, machineGit: GitIdentity | undefined, hub: string): GitIdentity {
  if (given !== undefined) return given;
  if (machineGit !== undefined) return machineGit;
  let host = "";
  try {
    host = new URL(hub.trim()).hostname.replace(/^\[|\]$/gu, "");
  } catch {}
  // An address with no name in it (an IP, localhost) names nothing: "fleetd", not "127".
  if (host === "" || isIP(host) !== 0 || host === "localhost") return { name: "fleetd", email: "noreply@fleetd.invalid" };
  return { name: hubNameOf(hub.trim()) || "fleetd", email: `noreply@${host}` };
}

/** The hub's host, as the rows name it. */
const hubNameOf = (hub: string) => {
  try {
    return new URL(hub).hostname.split(".")[0] || hub;
  } catch {
    return hub;
  }
};

/** The agents' Mac's node's own checks (node/agents_mac/rows.ts), one line each. */
export function macRows(list: Checklist, hubName: string, home = join(fleetdDir(), "node")) {
  for (const row of setupRows(home, hubName)) {
    if (row.state === "done") list.done(row.title, row.detail);
    else if (row.state === "failed") list.failed(row.title, row.detail, row.fix ?? "run fleetd init again");
    else list.warn(row.title, row.detail, row.fix);
  }
}

/** The tail of what a captured step printed, as its ✗ line with its own fix where it gave one. */
export function failedWithLog(list: Checklist, title: string, what: string, said: string[], fix: string) {
  const last = [...said].reverse().find((l) => l.startsWith("fleetd: "));
  if (last === undefined) {
    list.failed(title, what, fix);
    return;
  }
  const [why, ownFix] = splitFix(last.slice(8));
  // A failed step's message: "step 4 failed (exit 127):", its output, then its Fix; shown with the output's last line.
  const [head = "", ...output] = why.split("\n").filter((l) => l.trim() !== "");
  const line = output.length === 0 ? head : `${head.replace(/:$/, "")}: ${output.at(-1)!.trim()}`;
  list.failed(title, `${what}: ${line}`, why === ownFix ? fix : ownFix);
}

/** `machine add`'s notes (linger, an untested claude, …) as ! lines; the login note is the claude line's. */
export function notes(list: Checklist, said: string[]) {
  for (const line of said) {
    if (!line.startsWith("note: ")) continue;
    const note = line.slice(6);
    if (note.includes("not logged in")) continue;
    const [why, fix] = splitFix(note);
    list.warn("note", why, why !== fix ? fix : undefined);
  }
}

/** A worker's line: done when its node runs as a service; with --no-service, left to the user with its command. */
export function nodeLine(list: Checklist, title: string, added: Added, done: string) {
  if (added.runByHand === undefined) list.done(title, done);
  else {
    list.todo(
      title,
      "connected; fleetd isn't running there yet (--no-service)",
      `start fleetd on ${added.machineId}`,
      added.target.local ? added.runByHand : `ssh ${added.target.host} ${q(added.runByHand)}`,
    );
  }
}

function workerEnd(list: Checklist, ok: string, enrolled: boolean): number {
  const failed = list.failures().length > 0;
  const next = !enrolled
    ? JOIN_AGAIN
    : failed
      ? AGAIN
      : list.todos.length > 0
        ? "Then run fleetd init again."
        : `${ok} Its agents start from orders you send in the fleetd app.`;
  list.outro(list.needsYou(), next);
  return failed ? 1 : 0;
}

/** The worker's claude login: done, or offered at a terminal, else failed with how to log in. With the hub's own
 * Claude account (`account`, what its leads sign in with) a login there isn't needed. */
export async function workerClaude(ui: Ui, list: Checklist, added: Added, account?: string) {
  const title = `claude on ${added.machineId}`;
  const login = loginCommand(added.claude, added.claudeConfigDir);
  const fix = added.target.local ? login : `ssh -t ${added.target.host} ${q(login)}`;
  let loggedIn = added.loggedIn;
  let offered = false;
  for (;;) {
    if (loggedIn) {
      list.done(title, "logged in");
      return;
    }
    if (account !== undefined) {
      list.done(title, `agents sign in with ${account}, so it needs no login there`);
      return;
    }
    if (offered || !(await ui.offerToRun(list, `claude on ${added.machineId} isn't logged in. Log in now?`))) {
      // Nobody to ask (no terminal, --yes): the login is left to the person, with its command, not a failure.
      // A workspace's Claude API key reaches a machine that joins later by itself (claude_accounts/spread.ts): a
      // personal login is then not needed.
      const key = `not needed when the workspace has a Claude API key: it reaches ${added.machineId} from a machine that holds it`;
      if (!offered && !ui.interactive) list.todo(title, "not logged in", `log claude in on ${added.machineId} (${key})`, fix);
      else list.failed(title, "not logged in", fix);
      return;
    }
    offered = true;
    await claudeLogin(ui, list, attachedArgv(added.target, login), added.target.local);
    const out = await runSsh(added.target, loginStatusCommand(added.layout, added.claude, added.claudeConfigDir));
    try {
      loggedIn = JSON.parse(out.stdout.trim())?.loggedIn === true;
    } catch {
      loggedIn = false;
    }
  }
}

// ---- the hub's setup steps (`fleetd init --step <id>`) ----

/** setup_test, said as the step's line. Its fix is never this step again (`fleetd init --step <id>`, the one open):
 * the check's own words instead, where it has them. */
export async function tested(list: Checklist, client: import("../mcp_client.ts").McpClient, id: string): Promise<string> {
  const steps = await import("./steps.ts");
  list.start("Testing");
  try {
    const step = await steps.test(client, id);
    const [state, detail, fix] = steps.line(step);
    const own = fix === `fleetd init --step ${id}` ? (typeof step.fix?.label === "string" ? step.fix.label : undefined) : fix;
    list.finish(step.title, state, detail, own);
    return step.status;
  } catch (f) {
    if (!steps.isFailure(f)) throw f;
    list.failed("test", f.message, f.fix);
    return "look";
  }
}

/** `fleetd invite --name <name>` from the People step: the link and code are shown this once. */
async function inviteStep(opts: InitOptions, ui: Ui, list: Checklist) {
  const name = await ui.input(list, "Their name", "", "alice", needed);
  const { inviteCommand } = await import("../people.ts");
  const out = inviteCommand(["--name", name], opts.home);
  if (out.code === 0) {
    list.done(`invite ${name}`, "send them this:");
    list.note(out.stdout.replace(/\s+$/, ""));
  } else {
    list.failed(`invite ${name}`, out.stderr.trim().replace(/^fleetd: /, ""), "fleetd invite --name <name>");
  }
}

export async function walk(opts: InitOptions, ui: Ui, list: Checklist, client: import("../mcp_client.ts").McpClient, step: any, admin: AsAdmin = (use) => asOwner(opts.home, use)): Promise<string> {
  const steps = await import("./steps.ts");
  if (ui.interactive && step.id === "claude") {
    for (;;) {
      const picked = await ui.select<Company | "endpoint" | "later">(list, "Connect a model", [
        ["claude", COMPANY.claude.name, ""],
        ["openai", COMPANY.openai.name, ""],
        ["google", COMPANY.google.name, ""],
        ["xai", COMPANY.xai.name, ""],
        ["endpoint", "Your own endpoint", "a gateway, or models on your own server"],
        ["later", "Later", ""],
      ], "claude");
      if (picked === "later") {
        keepAnswer(opts.home, { claudeLogin: "skipped" });
        return step.status === "done" ? "done" : "later";
      }
      const how = picked === "endpoint" ? "endpoint" : await ui.select(list, `Connect ${COMPANY[picked].name}`, [
        ["login", COMPANY[picked].signIn, "your subscription"],
        ["key", "Use an API key", "billed to your account there"],
      ], "login");
      const tries = list.items.length;
      const connected = picked === "endpoint"
        ? await ownEndpoint(ui, list, client, admin)
        : how === "key"
          ? await companyKey(ui, list, client, admin, picked)
          : picked === "claude"
            ? await signIn(ui, list, candidates(opts.previous?.machines ?? {}, [], [])[0]!.machineId, admin)
            : await companySignIn(ui, list, admin, picked);
      if (connected) break;
      // A mistyped address or key asks again here; one left empty goes on, for later.
      if (!list.items.slice(tries).some((item) => item.state === "failed")) return "todo";
      list.settle((_, at) => at >= tries);
    }
  } else if (ui.interactive && step.id === "github") {
    const { githubOneTrip } = await import("../github_app.ts");
    list.note("Connect the workspace's GitHub App for pull requests. Private clones use gh on this machine.");
    const result = await githubOneTrip(opts.home, { interactive: true, say: (line) => list.note(line) });
    if (!result.ok) {
      list.note(result.line);
      return step.status;
    }
  } else {
    list.heading(`${step.title} · ${steps.needWords(step.need)}`);
    list.note(steps.guide(step));
    if (step.id === "people" && (await ui.offerToRun(list, "Invite someone now?"))) await inviteStep(opts, ui, list);
  }
  return tested(list, client, step.id);
}

/** `fleetd init --step <id>`: that one step against the hub this machine runs, then the next action. */
export async function openStep(opts: InitOptions, id: string, interactive: boolean): Promise<number> {
  const ui = new Ui(interactive);
  const list = new Checklist();
  const { connect } = await import("./doctor.ts");
  const steps = await import("./steps.ts");
  let client;
  try {
    client = await connect(opts.home);
  } catch (f) {
    if (!steps.isFailure(f)) throw f;
    list.failed("setup", f.message, f.fix);
    return 4;
  }
  let found;
  try {
    const all = await steps.list(client);
    if (all === undefined) {
      list.failed("setup", "this workspace has no setup steps yet", "fleetd update, then fleetd init --step again");
      return 1;
    }
    found = all.find((s) => s.id === id);
  } catch (f) {
    if (!steps.isFailure(f)) throw f;
    list.failed("setup", f.message, f.fix);
    return 4;
  }
  if (found === undefined) {
    list.failed("setup", `this workspace has no step ${id}`, "fleetd init");
    return 1;
  }
  try {
    const status = await walk(opts, ui, list, client, found);
    if (id === "claude") {
      list.outro([], status === "done" ? "Model connected. Waiting messages send automatically." : "Connect a model later: fleetd init --step claude");
      return status === "done" || status === "later" ? 0 : 1;
    }
    if (status === "done") {
      list.outro([], `Next: fleetd init lists what's left; the app's Settings › Setup guide has the same steps.`);
      return 0;
    }
    list.outro([], `Run fleetd init --step ${id} again when you've done it; it keeps what's done.`);
    return found.need?.kind === "required" ? 1 : 0;
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    list.stopSpinner();
    process.stderr.write(`${list.rich ? "   " : ""}${AGAIN}\n`);
    return 130;
  }
}
