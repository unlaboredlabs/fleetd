// Each doctor check as a pure function of what the hub read: a status, a plain message, and at most one fix, a
// command for a person to run, with the same ids and words.
import type {
  ClaudeHubApi,
  ClaudeSealedOn,
  ClaudeSubscription,
  ClaudeTest,
  DoctorCheck,
  DoctorFix,
  DoctorStatus,
  GithubApp,
  ModelSubscription,
  OnePasswordTest,
} from "../../shared/contracts.ts";
import { dirname } from "node:path";
import { keepManagerCommand } from "../../update/service.ts";
import type { HostCheck, MacHealth, NodeDisk, NodeLoad, NodeManager, NodeProbe, NodeRoot, ScreenHealth } from "../../shared/node_link.ts";
import type { RunnerInfo, WorktreeBase } from "../../shared/sessions.ts";
import { doctorAlert, fetchFailedText, fixLabel, start } from "../tasks/base.ts";
import { addCommand, type HubSetup, type MachineSetup, restartCommand } from "./config.ts";
import { clip, machineEntry, manual, placed, settingsFile } from "./entry.ts";
import { guide } from "./guide.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { macLoginSummary } from "../outage/rules.ts";
import { restoreCommand } from "../backup/trouble.ts";
import { shq } from "../../sandbox/providers/shell.ts";

export { claudeAccountOverride, clip } from "./entry.ts";

/** 1Password's service accounts page, where a new one is made and the old one revoked (hub/setup ONEPASSWORD_ACCOUNTS). */
export const ONEPASSWORD_ACCOUNTS = "https://start.1password.com/developer-tools/active";

/** A fix whose command runs on the hub's machine, though its check is a machine's. */
const onHub = (fix: DoctorFix): DoctorFix => ({ ...fix, on: "hub" });

function hubEntry(name: string, status: DoctorStatus, message: string, fix?: DoctorFix): DoctorCheck {
  const f = placed(fix, "hub");
  return { id: `hub/${name}`, scope: "hub", status, message: clip(message, 500), ...(f ? { fix: f } : {}) };
}

const trimDots = (s: string) => s.replace(/\.+$/, "");

// Hub checks

/** A probe of a URL: ok, or why it failed ("ECONNREFUSED", "TimeoutError", "HTTP 502"). */
export type Probe = { ok: true } | { ok: false; why: string };

export function hubReachable(url: string, probe: Probe, restart: string): DoctorCheck {
  return probe.ok
    ? hubEntry("reachable", "ok", `The workspace answers at ${url}.`)
    : hubEntry(
        "reachable",
        "fail",
        `The workspace does not answer at its own address ${url} (${probe.why}).`,
        manual("Restart the workspace service", restart),
      );
}

/** A finished command, or why it could not start (`ENOENT` when the binary is missing). */
export type CmdOutcome = { ran: true; exitCode: number; stdout: string; stderr: string } | { ran: false; error: string };

/** The oldest gh the merge train works with: 2.53 added `gh pr update-branch`, which it runs with --rebase. Ubuntu's
 * and Debian's own gh packages (2.4 to 2.45) are older. */
export const GH_FLOOR: readonly [number, number] = [2, 53];

/** The version `gh --version` prints first ("gh version 2.45.0 (2024-…)"), as [major, minor, patch]. */
export function ghVersion(text: string): [number, number, number] | undefined {
  const m = /gh version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : undefined;
}

/** Whether `version` is older than GH_FLOOR. */
export const ghTooOld = (version: readonly number[]) => version[0]! < GH_FLOOR[0] || (version[0] === GH_FLOOR[0] && version[1]! < GH_FLOOR[1]);

/** What a gh older than GH_FLOOR can't do, said the same everywhere. */
export const ghOldText = (version: readonly number[]) =>
  `gh ${version.join(".")} is too old to merge PRs, which needs gh ${GH_FLOOR.join(".")} or newer (gh pr update-branch): PRs wait and never merge`;

/**
 * gh on the hub's machine: installed, new enough for the merge train (`version`, from `gh --version`), and logged in.
 * `installGh` is the line that installs a current gh there.
 */
export function ghAuth(outcome: CmdOutcome, version?: CmdOutcome, installGh = "see https://github.com/cli/cli#installation"): DoctorCheck {
  if (!outcome.ran) {
    if (outcome.error === "ENOENT") {
      return hubEntry(
        "gh_auth",
        "fail",
        "The GitHub CLI (gh) is not installed on the workspace's machine; merging PRs and reading their checks need it.",
        manual(`Install gh ${GH_FLOOR.join(".")} or newer, then log in: ${installGh}`, "gh auth login"),
      );
    }
    return hubEntry("gh_auth", "unknown", `Could not run gh on the workspace's machine: ${outcome.error}`);
  }
  const v = version?.ran ? ghVersion(version.stdout) : undefined;
  if (v !== undefined && ghTooOld(v)) {
    return hubEntry(
      "gh_auth",
      "fail",
      `On the workspace's machine, ${ghOldText(v)}.`,
      manual(`Install a current gh from GitHub's own packages (the distribution's is older), then run fleetd doctor again`, installGh),
    );
  }
  if (outcome.exitCode !== 0) {
    return hubEntry(
      "gh_auth",
      "fail",
      "gh is not logged in on the workspace's machine; merging PRs and reading their checks need it until GitHub is connected.",
      manual(
        `Connect GitHub in ${settingsPath("Connections")}, or log gh in on the workspace's machine`,
        "gh auth login",
      ),
    );
  }
  const account = /account (\S+)/.exec(`${outcome.stdout}\n${outcome.stderr}`);
  const as = v === undefined ? "" : ` (gh ${v.join(".")})`;
  return account
    ? hubEntry("gh_auth", "ok", `gh is logged in on the workspace's machine as ${account[1]}${as}.`)
    : hubEntry("gh_auth", "ok", `gh is logged in on the workspace's machine${as}.`);
}

/** Below these the workspace's own disk warns, then fails: SQLite refuses every write once it is full. */
export const HUB_DISK_LOW = 2e9;
export const HUB_DISK_FULL = 2.5e8;

/** Free space where the workspace keeps its database; undefined when it can't be read (no file: tests). */
export function hubDisk(home: string, free: number | undefined): DoctorCheck | undefined {
  if (free === undefined) return undefined;
  const space = `${gb(free)} free where the workspace keeps its data (${home})`;
  if (free >= HUB_DISK_LOW) return hubEntry("disk", "ok", `${space}.`);
  const fix = manual(`Free space on the workspace's machine; the workspace carries on by itself once there is room`, `df -h ${home}`);
  return free < HUB_DISK_FULL
    ? hubEntry("disk", "fail", `${space}: the workspace can't save chats or work once the disk is full, and every request then fails.`, fix)
    : hubEntry("disk", "warn", `${space}: below ${gb(HUB_DISK_FULL)} the workspace stops saving.`, fix);
}

/** The workspace's database by its daily check, and its daily copies (hub/backup). */
export type DatabaseFacts = {
  dir: string;
  checked?: { at: number; ok: boolean; detail: string };
  newest?: { file: string; at: number };
  problem?: { why: string };
};

export function hubDatabase(f: DatabaseFacts, now: number): DoctorCheck {
  const when = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
  const copy = f.newest === undefined ? "no copy yet" : `its newest copy is ${f.newest.file}, from ${when(f.newest.at)} UTC`;
  if (f.checked !== undefined && !f.checked.ok) {
    return hubEntry(
      "database",
      "fail",
      `The workspace's database is damaged (${f.checked.detail}); requests that touch it fail. ${copy[0]!.toUpperCase()}${copy.slice(1)}.`,
      f.newest === undefined
        ? manual("Take out what can still be read, then import it into a fresh workspace (docs: Moving a workspace)", "fleetd export")
        : manual("Put the newest copy in place (docs: Moving a workspace › Restore from a daily copy); fleetd export first takes out what is newer", restoreCommand(dirname(f.dir), f.newest.file)),
    );
  }
  const checked = f.checked === undefined ? "" : `checked fine at ${when(f.checked.at)} UTC; `;
  if (f.problem !== undefined) {
    return hubEntry("database", "warn", `The workspace's database ${checked}today's copy wasn't made: ${f.problem.why}. ${copy[0]!.toUpperCase()}${copy.slice(1)}.`);
  }
  const old = f.newest !== undefined && now - f.newest.at > 2 * 24 * 3_600_000;
  return hubEntry("database", old ? "warn" : "ok", `The workspace's database ${checked}${copy}${old ? ", over two days old" : ""}; copies go in ${f.dir}.`);
}

/** What the hub keeps of its optional setup: each check below is there only once its step is set up. */
export type SetupFacts = {
  /** Who joined after the hub's first person, by name. */
  joined: string[];
  /** The hub's own GitHub App (D190), as the hub keeps it. */
  githubApp?: GithubApp;
  /** Each person's saved 1Password token (D235), by their name, with its last Test. */
  onepassword: [name: string, test?: OnePasswordTest][];
  /** The vault's root key (W549), as the hub loaded it. */
  vault?: VaultKeyFacts;
};

/** What `hub/vault_key` reads. */
export type VaultKeyFacts = {
  mode: "file" | "keyring" | "passphrase";
  path: string;
  locked: boolean;
  /** Why the key didn't load; absent when it did. */
  problem?: string;
  /** File or directory permissions open to other users. */
  unsafe: string[];
  recoverySaved: boolean;
};

/**
 * `hub/vault_key`: the vault's root key loaded from outside the hub's home, with safe permissions, opening what it
 * sealed; and its recovery code saved somewhere.
 */
export function vaultKey(f: VaultKeyFacts): DoctorCheck {
  if (f.unsafe.length > 0) {
    return hubEntry("vault_key", "fail", `The vault key is open to other users: ${f.unsafe.join("; ")}.`, manual(`run chmod 700 on its folder and chmod 600 on ${f.path}`));
  }
  if (f.problem !== undefined) {
    return hubEntry("vault_key", "fail", `The vault key didn't load: ${trimDots(f.problem)}.`, manual("re-enter the recovery code with `fleetd vault restore-key` on the workspace's machine"));
  }
  if (f.locked) {
    return hubEntry("vault_key", "warn", "The vault is locked until an owner or admin unlocks it with its passphrase: fills wait, variables already delivered keep working.", manual("unlock it in Settings › Vault"));
  }
  const where = f.mode === "file" ? `a file on this machine (${f.path})` : f.mode === "keyring" ? "this machine's keychain" : "a passphrase-locked file";
  if (!f.recoverySaved) {
    return hubEntry("vault_key", "warn", `The vault key is in ${where}, and its recovery code isn't saved yet: without both, cards and logins can't be opened again.`, manual("run `fleetd vault recovery-code` on the workspace's machine and keep the code somewhere safe"));
  }
  return hubEntry("vault_key", "ok", `The vault key is in ${where}; its recovery code is saved.`);
}

/**
 * The ids `setupChecks` answers for. Each is there only while its state is (someone joined, an App, a token, the
 * vault's key), so one missing from a read means it is gone, not that an earlier read still holds.
 */
export const SETUP_CHECK_IDS: ReadonlySet<string> = new Set(["hub/people", "hub/github_app", "hub/onepassword_vault", "hub/vault_key"]);

/** The setup checks the hub reads from its own state: someone else joined, the GitHub App. */
export function setupChecks(facts: SetupFacts): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  const j = facts.joined;
  const joined =
    j.length === 0
      ? undefined
      : j.length === 1
        ? `${j[0]} has joined.`
        : j.length === 2
          ? `${j[0]} and ${j[1]} have joined.`
          : `${j[0]} and ${j.length - 1} others have joined.`;
  if (joined !== undefined) out.push(hubEntry("people", "ok", joined));
  if (facts.githubApp) out.push(githubApp(facts.githubApp));
  const vault = onepasswordVault(facts.onepassword);
  if (vault) out.push(vault);
  if (facts.vault) out.push(vaultKey(facts.vault));
  return out;
}

const RANK: Record<DoctorStatus, number> = { ok: 0, unknown: 1, warn: 2, fail: 3 };

/**
 * `hub/onepassword_vault`: each saved 1Password service account reads exactly one vault, kept for fleetd. Read from
 * each token's last Test; the worst token decides, and every token as bad is named.
 */
export function onepasswordVault(tokens: [string, OnePasswordTest?][]): DoctorCheck | undefined {
  const page = "Settings › Account › 1Password";
  const oneVault = (name: string) =>
    manual(
      `${name} makes a service account for only fleetd's vault (${ONEPASSWORD_ACCOUNTS}), pastes its token in ${page} and revokes the old one`,
    );
  const read: [DoctorStatus, string, DoctorFix | undefined][] = tokens.map(([name, t]) => {
    if (!t) {
      return ["unknown", `${name}'s 1Password token is saved but not tested yet.`, manual(`${name} presses Test in ${page}`)];
    }
    if (!t.ok) {
      const said = trimDots(t.error ?? "1Password said nothing");
      return [
        "fail",
        `${name}'s 1Password token failed its Test on ${t.machineId}: ${said}.`,
        manual(`${name} checks the service account in 1Password, then pastes its token again in ${page}`),
      ];
    }
    const vaults = t.vaults ?? [];
    if (vaults.length === 0) {
      return ["warn", `${name}'s 1Password token reads no vault, so nothing can be imported from it.`, oneVault(name)];
    }
    if (vaults.length === 1) return ["ok", `${name}'s 1Password token reads one vault, ${vaults[0]}.`, undefined];
    return [
      "warn",
      `${name}'s 1Password token reads ${vaults.length} vaults (${vaults.join(", ")}): an agent on a machine holding it could read every item in each. Keep it to one vault with only what fleetd needs.`,
      oneVault(name),
    ];
  });
  if (read.length === 0) return undefined;
  // max_by_key keeps the last of equals; equal statuses are the same status, so any of them does.
  const worst = read.map(([s]) => s).reduce((a, b) => (RANK[b] >= RANK[a] ? b : a));
  const said = read.filter(([s]) => s === worst).map(([, line]) => line);
  const fix = read.find(([s]) => s === worst)?.[2];
  return hubEntry("onepassword_vault", worst, said.join(" "), fix);
}

/** `hub/github_app`: the hub's own GitHub App, installed somewhere, and what its last Test said. */
export function githubApp(app: GithubApp): DoctorCheck {
  const fix = (what: string) => manual(what, "fleetd github-app test");
  const installations = app.installations ?? [];
  if (installations.length === 0) {
    return hubEntry(
      "github_app",
      "warn",
      `The workspace's GitHub App "${app.name}" isn't installed on any repository yet.`,
      fix(`Install it on ${settingsPath("Connections")}, then Test`),
    );
  }
  const t = app.lastTest;
  if (t && !t.ok) return hubEntry("github_app", "fail", t.said, fix(`Check it on ${settingsPath("Connections")}, then Test`));
  if (t) return hubEntry("github_app", "ok", t.said);
  const places = installations.map((i) => i.account);
  return hubEntry("github_app", "ok", `The workspace's GitHub App "${app.name}" is installed on ${places.join(", ")}.`);
}

function ipv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && (p === "0" || !p.startsWith("0")))) {
    return undefined;
  }
  return parts.map(Number);
}

/** The eight segments of an IPv6 address (an IPv4 tail as its last two), or undefined when it isn't one. */
function ipv6(host: string): number[] | undefined {
  if (!host.includes(":")) return undefined;
  let text = host;
  const tail: number[] = [];
  const dot = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (dot) {
    const four = ipv4(dot[2] ?? "");
    if (!four) return undefined;
    tail.push((four[0]! << 8) | four[1]!, (four[2]! << 8) | four[3]!);
    text = dot[1]!.endsWith("::") ? dot[1]! : dot[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const read = (s: string) => {
    const parts = s === "" ? [] : s.split(":");
    return parts.every((p) => /^[0-9a-f]{1,4}$/.test(p)) ? parts.map((p) => parseInt(p, 16)) : undefined;
  };
  const head = read(halves[0] ?? "");
  const rest = halves.length === 2 ? read(halves[1] ?? "") : [];
  if (!head || !rest) return undefined;
  const fill = 8 - head.length - rest.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return undefined;
  return [...head, ...Array<number>(fill).fill(0), ...rest, ...tail];
}

/**
 * Why plain HTTP to `url` is safe, if it is: loopback never leaves the machine, and a tailnet address (100.64.0.0/10,
 * fd7a:115c:a1e0::/48 or a *.ts.net name) travels inside Tailscale's WireGuard tunnel.
 */
export function sealedHttp(url: string): string | undefined {
  const scheme = url.indexOf("://");
  const rest = scheme < 0 ? url : url.slice(scheme + 3);
  const authority = rest.split("/")[0] ?? "";
  const colon = authority.lastIndexOf(":");
  let host = authority;
  if (colon >= 0 && /^\d*$/.test(authority.slice(colon + 1))) host = authority.slice(0, colon);
  host = host.replace(/^[[\]]+|[[\]]+$/g, "").toLowerCase();
  const tailnet = "it stays inside your Tailscale network's encrypted connection";
  const local = "it never leaves this machine";
  const v4 = ipv4(host);
  if (v4) {
    if (v4[0] === 127) return local;
    return v4[0] === 100 && v4[1]! >= 64 && v4[1]! < 128 ? tailnet : undefined;
  }
  const v6 = ipv6(host);
  if (v6) {
    if (v6.every((s, i) => s === (i === 7 ? 1 : 0))) return local;
    return v6[0] === 0xfd7a && v6[1] === 0x115c && v6[2] === 0xa1e0 ? tailnet : undefined;
  }
  if (host === "localhost") return local;
  return host.endsWith(".ts.net") ? tailnet : undefined;
}

export function httpsReachable(config: HubSetup, problem: string | undefined, port: number, probe?: Probe): DoctorCheck {
  const serve = () =>
    manual(
      "Serve the workspace over HTTPS (Tailscale Serve shown, or a reverse proxy), then run fleetd init --url https://<that address>; it keeps the workspace's data",
      `tailscale serve --bg ${port}`,
    );
  if (problem !== undefined) return hubEntry("https", "warn", problem, serve());
  const url = config.url;
  if (url === undefined) {
    return hubEntry(
      "https",
      "warn",
      "The workspace has no address set up (fleetd init --url), so the desktop app and other machines cannot reach it over HTTPS.",
      serve(),
    );
  }
  if (!url.startsWith("https://")) {
    const why = sealedHttp(url);
    if (why !== undefined) return hubEntry("https", "ok", `The workspace's address ${url} is plain HTTP, which is fine: ${why}.`);
    return hubEntry(
      "https",
      "warn",
      `The workspace's address ${url} is not HTTPS; keys from the desktop app and other machines would cross the network unencrypted.`,
      serve(),
    );
  }
  if (!probe || probe.ok) return hubEntry("https", "ok", `The workspace is reachable over HTTPS at ${url}.`);
  return hubEntry(
    "https",
    "fail",
    `${url} does not answer (${probe.why}).`,
    manual("Check that HTTPS still points at the workspace", "tailscale serve status"),
  );
}

// Machine checks

/** The fields of `Machine` the checks read. */
export type MachineView = {
  machineId: string;
  /** "online", "degraded" or "offline". */
  status: string;
  lastSeenAt: string;
  degradedReason?: string;
  /** The agents' Mac, as its last hello said: it runs no claude, so its own checks stand in for the runner's. */
  agentsMac?: boolean;
};

/** Claude Code isn't on the machine and its node installs it once Claude is signed in to or used there: then the node
 * reports no problem with it, as it does where it can't. */
const comesByItself = (info: RunnerInfo) => info.version === undefined && (info.installsOnUse === true || (info.login === "logged_out" && info.problem === undefined));

/** Signing in there installs Claude Code first, so there is no command to run on the machine. */
const CONNECT_CLAUDE = manual("Connect Claude in Settings › AI & models");

/**
 * The one fix for a machine whose runner is unusable, from the cause its probe reports: the runner missing, a
 * protocol break, logged out. Two causes at once become one ordered sentence; undefined when it reports no cause.
 */
export function runnerFix(machineId: string, info: RunnerInfo): DoctorFix | undefined {
  if (comesByItself(info)) return CONNECT_CLAUDE;
  const name = guide.name;
  const install: [string, string] | undefined =
    info.version === undefined
      ? [`Install ${guide.product}`, guide.install]
      : info.conformanceOk === false
        ? [`Put the tested ${name}`, guide.pinTested]
        : undefined;
  const login = info.login === "logged_out" ? guide.loginFix(info.proxy !== undefined) : undefined;
  if (!install && login === undefined) return undefined;
  if (install && login === undefined) return manual(`${install[0]} on ${machineId}`, install[1]);
  // A key set in a file (claude.env) is fixed there: `claude auth login` wouldn't replace it.
  if (!install && info.loginFile !== undefined) return manual(`On ${machineId}, replace the ${name} key in ${info.loginFile}`);
  if (!install) {
    // Behind a proxy the proxy holds the login: nothing to paste.
    return info.proxy !== undefined
      ? manual(`On ${machineId}, ${login} (${name} goes through ${info.proxy})`)
      : manual(`Log ${name} in on ${machineId}`, login);
  }
  return manual(`On ${machineId}: ${install[1]}, then ${login}`);
}

/** The node's link to the hub; what it runs is checked by the runner checks. */
export function machineOnline(machine: MachineView, setup: MachineSetup | undefined, runner?: RunnerInfo): DoctorCheck {
  const id = machine.machineId;
  const restart = () =>
    manual(setup?.runByHand === undefined ? `Restart fleetd on ${id}` : `Start fleetd on ${id}: it runs there without a service`, restartCommand("node", setup));
  if (machine.status === "offline") {
    return machineEntry(id, "online", "fail", `${id} is offline (last seen ${machine.lastSeenAt}).`, machine.agentsMac ? undefined : restart());
  }
  if (machine.status === "degraded") {
    const reason = machine.degradedReason ?? "fleetd there reports a problem";
    // The node's reason carries its own "Fix: …"; the finding has one fix field, so it is cut from the text.
    const at = reason.indexOf(" Fix: ");
    const cause = at < 0 ? reason : reason.slice(0, at);
    const embedded = at < 0 ? undefined : trimDots(reason.slice(at + 6));
    // The cause decides the fix: a runner problem is fixed on the runner, and only a node with no runner cause
    // gets the restart.
    const fix = (runner && runnerFix(id, runner)) ?? (embedded !== undefined ? manual(`On ${id}`, embedded) : restart());
    // "Starting…" ends a sentence already.
    const said = trimDots(cause);
    return machineEntry(id, "online", "warn", `${id} isn't fully working: ${said}${said.endsWith("…") ? "" : "."}`, fix);
  }
  return machineEntry(id, "online", "ok", `${id} is online.`);
}

/** `claude_version`, `claude_login`, `runner_conformance` and `claude_self_update` from the node's runner report. */
export function runnerChecks(machineId: string, info: RunnerInfo): DoctorCheck[] {
  const name = guide.name;
  const versionCheck = `${name}_version`;
  const loginCheck = `${name}_login`;
  // Sessions use the machine's own runner setup, so the fix is the login the user would do for their own.
  const setup = guide.setup(info);
  const loginFix = () =>
    info.loginFile !== undefined
      ? manual(`On ${machineId}, replace the ${name} key in ${info.loginFile}`)
      : info.proxy !== undefined
      ? manual(`On ${machineId}, ${guide.loginFix(true)} (${name} goes through ${info.proxy})`)
      : manual(`Log ${name} in on ${machineId}`, guide.loginFix(false));
  let version: DoctorCheck;
  if (comesByItself(info)) {
    version = machineEntry(machineId, versionCheck, "ok", `${guide.product} isn't on ${machineId} yet: fleetd installs it there once Claude is connected.`);
  } else if (info.version === undefined) {
    version = machineEntry(
      machineId,
      versionCheck,
      "fail",
      `${name} is not installed on ${machineId}, so agents can't start there.`,
      manual(`Install ${guide.product} on ${machineId}`, guide.install),
    );
  } else {
    const problem = guide.versionProblem(info.version);
    version = problem
      ? machineEntry(
          machineId,
          versionCheck,
          "warn",
          problem[0],
          problem[1] === undefined ? undefined : manual(`Change the installed ${name}`, problem[1]),
        )
      : machineEntry(machineId, versionCheck, "ok", `${name} ${info.version.trim()} is supported.`);
  }
  const login = comesByItself(info)
    ? info.installsOnUse === true
      ? // Whose account it holds isn't known here, so it is no login that every agent there can use.
        machineEntry(machineId, loginCheck, "unknown", `${machineId} has no Claude login of its own: agents there use a Claude account connected in fleetd.`)
      : machineEntry(machineId, loginCheck, "unknown", `${machineId} has no Claude login. Only Claude's models need one.`, CONNECT_CLAUDE)
    : info.login === "logged_in"
      ? machineEntry(machineId, loginCheck, "ok", `${machineId}: ${setup}.`)
      : info.login === "logged_out"
        ? machineEntry(machineId, loginCheck, "fail", `${machineId}: ${setup}, so agents can't start there.`, loginFix())
        : machineEntry(machineId, loginCheck, "unknown", `fleetd on ${machineId} could not tell whether its ${name} is logged in.`);
  const conformance =
    info.conformanceOk === true
      ? machineEntry(machineId, "runner_conformance", "ok", `${name} talks to fleetd the way fleetd expects (${guide.protocol}).`)
      : info.conformanceOk === false
        ? machineEntry(
            machineId,
            "runner_conformance",
            "fail",
            info.problem ?? `${name} on ${machineId} did not answer fleetd's test the way fleetd expects, so agents there may fail.`,
            manual(`Put the tested ${name} on ${machineId}`, guide.pinTested),
          )
        : machineEntry(machineId, "runner_conformance", "unknown", `fleetd on ${machineId} has not tested its ${name} yet.`);
  // What isn't there yet can't have been tested.
  const out = comesByItself(info) ? [version, login] : [version, login, conformance];
  const selfUpdate = selfUpdateEntry(machineId, name, info);
  if (selfUpdate) out.push(selfUpdate);
  return out;
}

/** `<runner>_self_update`: the runner's own background update is off. Undefined from a node that doesn't say. */
function selfUpdateEntry(machineId: string, name: string, info: RunnerInfo): DoctorCheck | undefined {
  const check = `${name}_self_update`;
  if (info.selfUpdate === undefined) return undefined;
  if (!info.selfUpdate) {
    return machineEntry(
      machineId,
      check,
      "ok",
      `${name} on ${machineId} doesn't update itself: fleetd's update brings it to the version it was tested with.`,
    );
  }
  return machineEntry(
    machineId,
    check,
    "warn",
    `${name} on ${machineId} updates itself in the background, so its version can change while agents use it: fleetd turns that off when it starts there, and couldn't.`,
    manual(`On ${machineId}, set "DISABLE_AUTOUPDATER": "1" in the "env" of ${settingsFile(info)}, then restart fleetd there`),
  );
}

// Claude accounts (teams step 8, D200)

/** What the Claude checks read of the hub's accounts: never a key or token, only where each is and its last Test. */
export type ClaudeSetupView = {
  hubApi?: ClaudeHubApi;
  /** The hub's owner, by name, and their subscription; undefined on a hub with no owner. */
  owner?: [name: string, subscription?: ClaudeSubscription];
  /** Any account is set up: else every machine runs on its own login. */
  configured: boolean;
  /** Every machine agents run on. */
  machines: string[];
  /** The companies beside Claude: any one connected makes the Model step done, as Claude does. */
  models?: ModelSetupView[];
  /** An added endpoint with a model the pickers offer, by its name: it makes the step done too. */
  endpoint?: string;
};

/** A company beside Claude as the Model step reads it: the workspace's key for it, and the owner's own sign-in. */
export type ModelSetupView = {
  /** The checks' name: `hub/<id>_key`, `hub/<id>_owner`. */
  id: "openai" | "google" | "xai";
  /** As a person reads it: "OpenAI", "Google". */
  title: string;
  /** Where its keys are made, for the fix: "OpenAI's platform". */
  keysAt: string;
  key?: ClaudeHubApi;
  owner?: [name: string, subscription?: ModelSubscription];
};

/** One account's state as a check: its last Test failed, machines don't hold it, it is untested, or it works. */
function accountEntry(
  name: string,
  what: string,
  sealedOn: ClaudeSealedOn[],
  lastTest: ClaudeTest | undefined,
  machines: string[],
  fix: string,
): DoctorCheck {
  if (lastTest && !lastTest.ok) {
    const said = trimDots(lastTest.error ?? "claude failed");
    return hubEntry(name, "fail", `${what} failed its Test on ${lastTest.machineId}: ${said}.`, manual(fix));
  }
  const missing = machines.filter((m) => !sealedOn.some((s) => s.machineId === m));
  if (missing.length > 0) {
    const list = missing.join(", ");
    return hubEntry(
      name,
      "warn",
      `${what} isn't on ${list} yet, so nothing there can use it: it is copied to a machine from one that has it while both are online.`,
      manual(`Bring a machine that has it online, or save it again while ${list} ${missing.length === 1 ? "is" : "are"} online`),
    );
  }
  // Saved is set up: untested, it wants a look rather than reading as nothing there (setup reads the first set up).
  return lastTest
    ? hubEntry(name, "ok", `${what} works: tested on ${lastTest.machineId}.`)
    : hubEntry(name, "warn", `${what} is saved but not tested yet.`, manual("Press Test beside it"));
}

/** `hub/claude_key`: the hub's API configuration. */
export function claudeKey(setup: ClaudeSetupView): DoctorCheck {
  const api = setup.hubApi;
  if (!api) {
    return hubEntry("claude_key", "unknown", "The workspace has no Claude API key.", manual("Add one in Settings › AI & models"));
  }
  const what = api.endpoint ? `The workspace's Claude API key (through ${api.endpoint})` : "The workspace's Claude API key";
  return accountEntry(
    "claude_key",
    what,
    api.sealedOn,
    api.lastTest ?? undefined,
    setup.machines,
    "Check the key and endpoint in Settings › AI & models, then save them again",
  );
}

/** `hub/claude_owner`: the hub owner's own subscription. */
export function claudeOwner(setup: ClaudeSetupView): DoctorCheck {
  if (!setup.owner) return hubEntry("claude_owner", "unknown", "The workspace has no owner to connect a subscription.");
  const [name, sub] = setup.owner;
  if (!sub) {
    return hubEntry(
      "claude_owner",
      "unknown",
      `${name}, the workspace's owner, has no Claude subscription connected.`,
      manual(`${name} connects it in Settings › AI & models`),
    );
  }
  return accountEntry(
    "claude_owner",
    `${name}'s Claude subscription`,
    sub.sealedOn,
    sub.lastTest ?? undefined,
    setup.machines,
    `${name} signs in with Claude again in Settings › AI & models`,
  );
}

/** `hub/openai_key`, `hub/google_key`: the workspace's key for a company beside Claude, as Claude's is read. */
export function modelKey(setup: ClaudeSetupView, m: ModelSetupView): DoctorCheck {
  const name = `${m.id}_key`;
  if (!m.key) return hubEntry(name, "unknown", `The workspace has no ${m.title} API key.`, manual("Add one in Settings › AI & models"));
  const what = m.key.endpoint ? `The workspace's ${m.title} API key (through ${m.key.endpoint})` : `The workspace's ${m.title} API key`;
  return accountEntry(name, what, m.key.sealedOn, m.key.lastTest ?? undefined, setup.machines, `Copy the key again from ${m.keysAt} and save it in Settings › AI & models`);
}

/**
 * `hub/openai_owner`, `hub/google_owner`: the owner's own sign-in to a company beside Claude. Signing in proves it
 * works (the company named the plan), so one never tested is set up; one whose last Test failed is not.
 */
export function modelOwner(setup: ClaudeSetupView, m: ModelSetupView): DoctorCheck {
  const name = `${m.id}_owner`;
  if (!setup.owner) return hubEntry(name, "unknown", "The workspace has no owner to sign in.");
  const [who] = setup.owner;
  const sub = m.owner?.[1];
  if (!sub) return hubEntry(name, "unknown", `${who}, the workspace's owner, isn't signed in to ${m.title}.`, manual(`${who} signs in in Settings › AI & models`));
  const what = `${who}'s ${m.title} sign-in`;
  const fix = `${who} signs in to ${m.title} again in Settings › AI & models`;
  if (sub.lastTest && !sub.lastTest.ok) return accountEntry(name, what, sub.sealedOn, sub.lastTest, setup.machines, fix);
  const missing = setup.machines.filter((x) => !sub.sealedOn.some((s) => s.machineId === x));
  if (missing.length > 0 && missing.length === setup.machines.length) return accountEntry(name, what, sub.sealedOn, undefined, setup.machines, fix);
  return hubEntry(name, "ok", `${what} works${sub.plan ? ` (${sub.plan})` : ""}.`);
}

/** The Claude checks, those of the companies beside it and an added endpoint's, as the Model step reads them. */
export const modelChecks = (setup: ClaudeSetupView): DoctorCheck[] => [
  claudeKey(setup),
  claudeOwner(setup),
  ...(setup.models ?? []).flatMap((m) => [modelKey(setup, m), modelOwner(setup, m)]),
  ...(setup.endpoint === undefined ? [] : [hubEntry("endpoint", "ok", `${setup.endpoint} has a model switched on that a machine here can run.`)]),
];

/** The usage breaker's view (hub/usage/service.rs `UsageBreaker`). */
export type UsageBreaker = { state: string; until?: string; checkAt?: string; message?: string };

export function usageBreaker(machineId: string, breaker: UsageBreaker): DoctorCheck {
  if (breaker.state === "closed") return machineEntry(machineId, "usage_breaker", "ok", "Agents here aren't paused for a Claude usage limit.");
  const wait =
    breaker.until !== undefined
      ? `Wait for the reset (${breaker.until})`
      : breaker.checkAt !== undefined
        ? `Nothing: fleetd tries the login again by itself (next at ${breaker.checkAt})`
        : "Wait for the reset";
  return machineEntry(
    machineId,
    "usage_breaker",
    "warn",
    breaker.message ?? `Agents on ${machineId} are paused because its Claude login hit a usage limit.`,
    manual(
      `${wait}, or once the login has capacity press Resume at the end of the "Blocked: …" line above the message box in the chat of a bot paused on ${machineId}`,
    ),
  );
}

/** An open recovery breaker: the agents whose deaths opened it (none when that isn't known), the ones that wait, and when it closes ("10:42 UTC"). */
export type RecoveryPaused = { openedBy: string[]; waiting: string[]; until: string };

export function recoveryBreaker(machineId: string, paused: RecoveryPaused | undefined): DoctorCheck {
  if (!paused) {
    return machineEntry(machineId, "recovery", "ok", `Agents on ${machineId} that stop unexpectedly start again on their own.`);
  }
  const n = paused.waiting.length;
  const opened = paused.openedBy.length;
  const stopped = opened === 0 ? "agents kept stopping unexpectedly there" : `${opened} agents stopped unexpectedly there within 10 min (${paused.openedBy.join(", ")})`;
  const waiting = n === 0 ? "" : ` ${n} wait${n === 1 ? "s" : ""}: ${paused.waiting.join(", ")}.`;
  return machineEntry(
    machineId,
    "recovery",
    "warn",
    `Restarting stopped agents is paused on ${machineId}: ${stopped}.${waiting} Restarts begin again at ${paused.until} if no other agent stops there, or once one there finishes.`,
    manual(`Find out what stops agents on ${machineId} (its memory, its build tools); its lead can continue one now`),
  );
}

/** A session a node runs that no task or lead of this hub owns. */
export type UnownedSession = { threadId: string; title: string };

export function unownedSessions(machineId: string, offline: boolean, sessions: UnownedSession[]): DoctorCheck {
  if (offline) return machineEntry(machineId, "sessions", "unknown", `${machineId} is offline.`);
  if (sessions.length === 0) {
    return machineEntry(machineId, "sessions", "ok", `Every Claude session running on ${machineId} belongs to an agent or a lead.`);
  }
  const named = sessions.slice(0, 5).map((s) => `"${clip(s.title, 60)}" (${s.threadId})`);
  const more = sessions.length - named.length > 0 ? ` and ${sessions.length - named.length} more` : "";
  return machineEntry(
    machineId,
    "sessions",
    "warn",
    `${machineId} runs ${sessions.length} session${sessions.length === 1 ? "" : "s"} that belong to no agent or lead of this workspace: ${named.join(", ")}${more}. fleetd doesn't watch them or count them toward any limit.`,
    manual(`Read it with thread_tail; if nothing should be running it, stop its claude on ${machineId}`),
  );
}

/** The probe's result, or why there is none ("lab-a is offline."). */
export type ProbeRead = { ok: true; probe: NodeProbe } | { ok: false; why: string };

export function commitIdentity(machineId: string, read: ProbeRead, config: HubSetup): DoctorCheck {
  if (!read.ok) return machineEntry(machineId, "commit_identity", "unknown", read.why);
  const probe = read.probe;
  const want = config.gitIdentity?.email;
  // Setup writes the identity into the node's unit; by hand, git's global config is the place.
  const set = (): DoctorFix => {
    if (want === undefined) {
      return manual(
        `Set the commit identity on ${machineId}`,
        "git config --global user.email '<id>+<user>@users.noreply.github.com'",
      );
    }
    const m = config.machines[machineId];
    if (m) {
      return onHub(
        manual(`Run machine setup again from the workspace to write the workspace's identity into ${machineId}'s service`, addCommand(m)),
      );
    }
    // Joined by itself (fleetd pair --worker): the join command carries the identity.
    return onHub(
      manual(
        `Join ${machineId} again: run this on the workspace's machine, then the line it prints on ${machineId}; it carries the identity`,
        `fleetd pair --worker ${machineId}`,
      ),
    );
  };
  const email = probe.gitEmail;
  if (email === undefined) {
    return machineEntry(machineId, "commit_identity", "fail", `No git commit identity is set on ${machineId}.`, set());
  }
  const from = probe.gitEmailFrom === "env" ? "the service environment" : "git's global config";
  if (want !== undefined && email.toLowerCase() !== want.toLowerCase()) {
    return machineEntry(
      machineId,
      "commit_identity",
      "warn",
      `Commits on ${machineId} use ${email} (from ${from}); the workspace's identity is ${want}.`,
      set(),
    );
  }
  const noreply = /@users\.noreply\.github\.com$/i.test(email) ? ", a GitHub noreply address" : "";
  return machineEntry(machineId, "commit_identity", "ok", `Commits on ${machineId} use ${email} (from ${from}${noreply}).`);
}

/** `service_manager`: whether systemd starts the user's service manager, and the hub or node in it, again by itself
 * (cli/setup/units.ts). `scope` "hub" for the hub's own, else the machine's id; `what` the service it runs. Undefined
 * where there is nothing to tell: off Linux, outside a systemd user unit, a node too old to say. */
export function serviceManager(scope: string, what: "workspace" | "node", manager: NodeManager | undefined): DoctorCheck | undefined {
  if (manager === undefined) return undefined;
  const { user, uid } = manager;
  const entry = (status: DoctorStatus, message: string, fix?: DoctorFix) =>
    scope === "hub" ? hubEntry("service_manager", status, message, fix) : machineEntry(scope, "service_manager", status, message, fix);
  if (manager.linger && manager.restarts) {
    return entry("ok", `If ${user}'s service manager stops, systemd starts it again within seconds, and the ${what} with it.`);
  }
  const where = scope === "hub" ? "the workspace's machine" : scope;
  const fix = manual(`As an admin on ${where}, once`, keepManagerCommand(user, uid, !manager.linger));
  return manager.linger
    ? entry(
        "warn",
        `If ${user}'s service manager (systemd --user) stops, nothing starts it again until ${user} logs in: the ${what} stays down, and every agent with it.`,
        fix,
      )
    : entry("warn", `Linger is off for ${user}: the ${what} stops when ${user} logs out, and starts again only at their next login.`, fix);
}

/** What root runs to set fleetd up again as a user of its own, as the installer offers on Linux as root
 * (site/install.sh as_root); linger only where systemd runs the user's services. */
export const ownUserCommand = (systemd: boolean) =>
  `useradd -m -s /bin/bash fleetd && ${systemd ? "loginctl enable-linger fleetd && " : ""}su - fleetd -c 'curl -fsSL https://fleetd.sh | sh'`;

/** `as_root`: the workspace or a node runs as root, where Claude Code won't run agents (it refuses to skip its
 * permission prompts as root), so every agent fails. `scope` "hub" for the workspace's own, else the machine's id.
 * Undefined where it doesn't: fleetd's own computers say they are a sandbox (IS_SANDBOX), and an older node can't say. */
export function asRoot(scope: string, root: NodeRoot | undefined): DoctorCheck | undefined {
  if (root === undefined) return undefined;
  const [what, where] = scope === "hub" ? ["The workspace", "the workspace's machine"] : [`${scope}'s node`, scope];
  const message = `${what} runs as root, and Claude Code won't run agents as root: every agent fails to start.`;
  const fix = manual(`As root on ${where}, make a user for fleetd and set fleetd up again as it`, ownUserCommand(root.systemd));
  return scope === "hub" ? hubEntry("as_root", "fail", message, fix) : machineEntry(scope, "as_root", "fail", message, fix);
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** Free space where the node's worktrees live, from its heartbeat, and whether the guard holds new agents there. */
export function diskSpace(machineId: string, offline: boolean, disk: NodeDisk | undefined, paused: string | undefined): DoctorCheck {
  if (!disk || offline) {
    const why = offline ? `${machineId} is offline.` : `fleetd on ${machineId} hasn't reported its free disk space.`;
    return machineEntry(machineId, "disk", "unknown", why);
  }
  const free = disk.freeBytes;
  const min = disk.minFreeBytes;
  const where = disk.volume === "home" ? `in ${machineId}'s node home` : `where ${machineId} keeps agents' working copies`;
  const space = `${gb(free)} free of ${gb(disk.totalBytes)} ${where}`;
  if (paused === undefined && disk.undeletable?.length) {
    const folders = disk.undeletable;
    return machineEntry(
      machineId,
      "disk",
      "warn",
      `${space}. fleetd is done with ${folders.join(" and ")} but can't delete ${folders.length > 1 ? "them: they hold" : "it: it holds"} another user's files.`,
      manual(`As root on ${machineId}, delete what fleetd can't`, `rm -rf ${folders.map(shq).join(" ")}`),
    );
  }
  if (paused === undefined) {
    const floor = min > 0 ? `new agents pause below ${gb(min)}` : "minFreeGb 0 turns the disk pause off";
    return machineEntry(machineId, "disk", "ok", `${space}; ${floor}.`);
  }
  const message = `${paused}. ${space}. Running agents keep going; new ones start again once it has room.`;
  if (free < min) {
    return machineEntry(
      machineId,
      "disk",
      "fail",
      message,
      manual(`Free disk space on ${machineId}: an agent's working copy is deleted once its PR merges`),
    );
  }
  return machineEntry(machineId, "disk", "warn", message);
}

/** Below this the agents' Mac's disk warns: it frees build caches and idle folders by itself from here (node/mac_tool
 * `relieve`). */
export const MAC_DISK_LOW = 30e9;
/** Below this it refuses new jobs, pushes and simulators once it has freed what it could (node/mac_tool `FLOOR`). */
export const MAC_DISK_FULL = 20e9;

/**
 * The agents' Mac's free space, from its heartbeat. It runs no agents, so the disk pause means nothing there; its
 * builds and simulators are what run out (Nov 22: 1.1 GB left, every iOS build failing, and this said ok).
 */
export function macDisk(machineId: string, offline: boolean, disk: NodeDisk | undefined): DoctorCheck {
  if (!disk || offline) {
    const why = offline ? `${machineId} is offline.` : `fleetd on ${machineId} hasn't reported its free disk space.`;
    return machineEntry(machineId, "disk", "unknown", why);
  }
  const space = `${gb(disk.freeBytes)} free of ${gb(disk.totalBytes)} on ${machineId}`;
  if (disk.freeBytes >= MAC_DISK_LOW) return machineEntry(machineId, "disk", "ok", `${space}.`);
  const fix = manual(
    `Free disk space on ${machineId}: delete what isn't fleetd's, or the simulators no installed Xcode runs`,
    "xcrun simctl delete unavailable",
  );
  if (disk.freeBytes < MAC_DISK_FULL) {
    return machineEntry(
      machineId,
      "disk",
      "fail",
      `${space}: below ${gb(MAC_DISK_FULL)} fleetd frees rebuildable caches by itself and refuses builds and simulators while cleanup commands via mac run still run.`,
      fix,
    );
  }
  return machineEntry(
    machineId,
    "disk",
    "warn",
    `${space}: below ${gb(MAC_DISK_LOW)} fleetd frees old builds, rebuildable caches and idle agents' folders by itself, and refuses builds and simulators below ${gb(MAC_DISK_FULL)}.`,
    fix,
  );
}

/**
 * A screen kind's health from the heartbeat: `unavailable` fails, the rest pass. Android and Linux desktop screens are
 * optional extras (`optional`): one unavailable warns, as a machine runs agents without it.
 */
function screen(machineId: string, name: string, offline: boolean, health: ScreenHealth | undefined, optional = false): DoctorCheck | undefined {
  if (!health || offline) return undefined;
  const status: DoctorStatus = health.state === "unavailable" ? (optional ? "warn" : "fail") : "ok";
  const fix = health.fix === undefined ? undefined : manual(`On ${machineId}; fleetd there checks again by itself within minutes`, health.fix);
  return machineEntry(machineId, name, status, health.message, fix);
}

/** Whether agents on the machine can use a browser, from the heartbeat's own check; undefined from one that says
 * nothing of it (offline, or an older node). Agents run without one, so a missing browser warns. */
export function browserSessions(machineId: string, offline: boolean, hosts: HostCheck[] | undefined): DoctorCheck | undefined {
  const line = hosts?.find((h) => h.host === "browser");
  if (!line) return undefined;
  const message = line.ready ? `${line.detail}.` : `Agents on ${machineId} can't use a browser. ${line.detail}.`;
  return screen(machineId, "browser", offline, { state: line.ready ? "ready" : "unavailable", message, ...(typeof line.fix === "string" ? { fix: line.fix } : {}) }, true);
}

/** Whether the machine can host android sessions; undefined where they are off (or offline, or an older node). */
export const androidSessions = (machineId: string, offline: boolean, health?: ScreenHealth) =>
  screen(machineId, "android", offline, health, true);

/** Whether the Mac can host iOS sessions; undefined where they are off (or offline, or an older node). */
export const iosSessions = (machineId: string, offline: boolean, health?: ScreenHealth) => screen(machineId, "ios", offline, health);

/** Whether the machine can host Linux desktop sessions; undefined where they are off (or offline, or an older node). */
export const desktopSessions = (machineId: string, offline: boolean, health?: ScreenHealth) =>
  screen(machineId, "desktop", offline, health, true);

/** The agents' Mac's setup checks (`mac_<check>`), as its node ran them last, from its heartbeat. */
export function macSetup(machineId: string, offline: boolean, health: MacHealth | undefined): DoctorCheck[] {
  if (offline) return [machineEntry(machineId, "mac_login", "fail", macLoginSummary(machineId))];
  if (!health) return [];
  return health.checks.map((c) => {
    const status: DoctorStatus = c.state === "ok" || c.state === "warn" || c.state === "fail" ? c.state : "unknown";
    const fix = c.fix === undefined ? undefined : manual(`${c.fix}; ${machineId} checks again within a minute`, c.command);
    return machineEntry(machineId, `mac_${c.id}`, status, c.message, fix);
  });
}

/** `<mac>/mac_one_node`: no other machine of this hub runs on the agents' Mac, as the nodes' fingerprints say. */
export function macOneNode(machineId: string, others: string[]): DoctorCheck {
  const other = others[0];
  if (other === undefined) {
    return machineEntry(machineId, "mac_one_node", "ok", "No other copy of fleetd for this workspace runs on this Mac.");
  }
  return machineEntry(
    machineId,
    "mac_one_node",
    "fail",
    `${others.join(", ")} is connected from this Mac too, under another name: the workspace would treat it as another machine.`,
    onHub(
      manual(
        "On the workspace (push its agents' work first). If it ran in another account on this Mac, stop it there too: launchctl bootout gui/$(id -u)/sh.fleetd.node; rm -rf ~/.fleetd/node",
        `fleetd machine remove ${other}`,
      ),
    ),
  );
}

/** Whether git could fetch each project's remote at the last worktree started there. Undefined until one started. */
export function gitFetch(machineId: string, bases: [string, WorktreeBase][], now: string): DoctorCheck | undefined {
  if (bases.length === 0) return undefined;
  const failing = bases.flatMap(([project, b]) => {
    const kind = doctorAlert(b);
    return kind === undefined ? [] : [[project, b, kind] as const];
  });
  const first = failing[0];
  if (!first) {
    // Only what the last starts showed: a fetch that worked, an offline one, or no remote to fetch.
    const each = bases.map(([project, b]) =>
      b.error === undefined
        ? `${project} fetched its remote`
        : b.error.kind === "no_remote"
          ? `${project} has no remote`
          : `${project} was offline (from ${start(b, now)})`,
    );
    return machineEntry(machineId, "git_fetch", "ok", `At each bot's last start on ${machineId}: ${each.join("; ")}.`);
  }
  const [project, base, kind] = first;
  const [text, command] = fetchFailedText(project, base, now);
  const more = failing.length === 1 ? "" : ` ${failing.length - 1} more bots fail too.`;
  const status: DoctorStatus = kind === "auth" || kind === "no_ssh" ? "fail" : "warn";
  return machineEntry(machineId, "git_fetch", status, `${text}${more}`, manual(fixLabel(kind, machineId), command));
}

/** A fork's default branch behind its upstream's: agents start from the fork. Undefined when no project is a fork. */
export function forkBehind(machineId: string, bases: [string, WorktreeBase][]): DoctorCheck | undefined {
  const forks = bases.filter(([, b]) => b.forkBehind !== undefined);
  if (forks.length === 0) return undefined;
  const behind = forks.find(([, b]) => (b.forkBehind ?? 0) > 0);
  if (!behind) {
    return machineEntry(machineId, "fork_behind", "ok", "Each fork's default branch has everything upstream's has.");
  }
  const [project, b] = behind;
  const slash = b.ref.indexOf("/");
  const branch = slash < 0 ? b.ref : b.ref.slice(slash + 1);
  return machineEntry(
    machineId,
    "fork_behind",
    "warn",
    `${project}: your fork's ${branch} is ${b.forkBehind} behind upstream, and agents start from it; \`gh repo sync\` brings it up to date.`,
    manual("Sync the fork with upstream: GitHub's Sync fork button, or `gh repo sync <owner>/<fork>`"),
  );
}
