// The hub admin's setup: one list of steps that `fleetd init`, the app's first
// run and the relaunched Setup guide all render. Each step's guide (why, the values to paste computed for this hub, the
// provider's pages) is here; its status is read from the doctor's checks, never from how far a wizard got.
import { isIP } from "node:net";
import type {
  DoctorCheck,
  DoctorStatus,
  HubSetupStep,
  SetupGroup,
  SetupLink,
  SetupNeed,
  SetupPart,
  SetupStatus,
  SetupStepId,
  SetupValue,
  SetupWay,
} from "../../shared/contracts.ts";
import { VERSION } from "../../shared/version.ts";
import { sealedHttp } from "../doctor/checks.ts";
import { phoneUrl, workerReachNote } from "../pair/urls.ts";
import { settingsPath } from "../../shared/settings_path.ts";

const link = (label: string, url: string): SetupLink => ({ label, url });
const value = (label: string, v: string): SetupValue => ({ label, value: v });
const noted = (label: string, v: string, note: string): SetupValue => ({ label, note, value: v });
/** Words to follow, not a value to paste. */
const plain = (label: string, words: string): SetupValue => ({ label, plain: true, value: words });
/** A command to run, with where. */
const command = (label: string, cmd: string, note?: string): SetupValue => ({
  command: true,
  label,
  ...(note === undefined ? {} : { note }),
  value: cmd,
});

function part(title: string, note: string | undefined, links: SetupLink[], values: SetupValue[]): SetupPart {
  return { links, ...(note === undefined ? {} : { note }), title, values };
}

const way = (label: string | undefined, checks: string[]): SetupWay => ({ checks, ...(label === undefined ? {} : { label }) });

/** The host's first label, which names this workspace at each provider: `fleetd on devbox`. */
/** Whether `hub` is plain HTTP at a bare address that is neither this machine's nor a tailnet's: a LAN's. */
function lanHttp(hub: string): boolean {
  let host: string;
  try {
    const u = new URL(hub);
    if (u.protocol !== "http:") return false;
    host = u.hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return isIP(host) !== 0 && sealedHttp(hub) === undefined;
}

export function hostOf(hub: string): string {
  const scheme = hub.indexOf("://");
  const rest = scheme < 0 ? hub : hub.slice(scheme + 3);
  const authority = rest.split("/")[0] ?? "";
  const colon = authority.lastIndexOf(":");
  let host = colon >= 0 && /^[0-9]*$/.test(authority.slice(colon + 1)) ? authority.slice(0, colon) : authority;
  host = host.replace(/^\[+|\]+$/g, "");
  // An address names no machine: say "workspace".
  if (host === "" || isIP(host) !== 0) return "workspace";
  return host.split(".")[0] ?? "workspace";
}

/** cli/setup/units.rs `q`: a value quoted for the shell when it needs it. */
export function q(v: string): string {
  return v !== "" && /^[A-Za-z0-9_/.,:@%+=-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`;
}

/** cli/pair.rs `mac_flags`: what a join line for the agents' Mac adds. */
export const macFlags = (version: string) => (version === "0.0.0" ? " --mac" : ` --mac --version ${q(version)}`);

/** What an admin pastes once on the agents' Mac, in the account it joins from: each line commented with why. */
export const MAC_ADMIN_BLOCK = `# Xcode's licence and its system components, which only an admin can accept and install. Skipped while no Xcode is
# selected yet: setup's Xcode check then says the one command that installs or selects it.
d="$(xcode-select -p 2>/dev/null)" && test -x "$d/usr/bin/xcodebuild" && sudo xcodebuild -license accept && sudo xcodebuild -runFirstLaunch
# Simulators and debugging with no password prompt, for this account.
sudo DevToolsSecurity -enable
sudo dseditgroup -o edit -a "$(id -un)" -t user _developer`;

/** Optional (D309): a standard user of its own for agents, made from an admin's account. */
export const MAC_USER_BLOCK = `# A standard user of its own for agents. You choose its password and keep it.
sudo sysadminctl -addUser agents -fullName "fleetd agents" -password -
sudo dseditgroup -o edit -a agents -t user _developer
# Your own home closed to other users, agents included.
chmod 700 ~`;

/** 1Password's page that makes a service account, and the one listing them. */
export const ONEPASSWORD_NEW = "https://start.1password.com/developer-tools/infrastructure-secrets/serviceaccount/";
export const ONEPASSWORD_ACCOUNTS = "https://start.1password.com/developer-tools/active";

/** The Mac's own checks (node_link.rs `MacCheckId::ALL`). */
export const MAC_CHECKS = ["developer", "xcode", "ios_runtime", "accessibility", "screen_recording", "gui_session", "tools", "keep_awake"];

/** Every step in order, its values computed for `hub` (the URL devices reach it at), status still to read. */
export function guides(hub: string, version = VERSION): HubSetupStep[] {
  const base = hub.replace(/\/+$/, "");
  const host = hostOf(base);
  const name = `fleetd on ${host}`;
  const step = (id: SetupStepId, group: SetupGroup, title: string, why: string, need: SetupNeed, rest: Partial<HubSetupStep>): HubSetupStep => ({
    fields: [],
    group,
    id,
    need,
    parts: [],
    status: "todo",
    title,
    ways: [],
    why,
    ...rest,
  });
  return [
    step("address", "hub", "Where the workspace listens", "Your devices and machines reach the workspace at this address; a Tailscale network keeps it off the public internet.", { kind: "required" }, {
      parts: [
        part(
          "Pick the address",
          // A bare address that isn't this machine's or a tailnet's is a LAN's (the wizard offers no public one).
          lanHttp(base)
            ? "This address is plain HTTP on your network, so keys from the app cross it unencrypted: put HTTPS in front of it (Tailscale Serve, or a reverse proxy), or reach it over Tailscale. On a server, see Install › Run it on a server in the docs."
            : "Your Tailscale network keeps it private, and plain HTTP is fine there. HTTPS (Tailscale Serve) is optional.",
          [link("Tailscale admin", "https://login.tailscale.com/admin/machines")],
          [
            noted(
              "Workspace address",
              base,
              // "This machine only" is a fine choice, so the step stays done; it just says what it rules out.
              phoneUrl([base]) === undefined
                ? "Only this machine can reach the workspace: phones and other machines can't join. To change that, on " +
                    "the workspace, run fleetd init --listen <ip>:<port> --url http://<name>:<port>."
                : "Another address: on the workspace's machine, run fleetd init --listen <ip>:<port> --url http://<name>:<port>.",
            ),
          ],
        ),
      ],
      test: "Reach the workspace at its address",
      ways: [way(undefined, ["hub/reachable", "hub/https", "hub/service_manager", "hub/as_root"])],
    }),
    // Where agents run (D594): a computer of the team's, directly on it.
    step("machines", "hub", "Where agents run", "A computer of yours: agents run on it directly.", { kind: "required" }, {
      parts: [
        part(
          "A computer",
          `The workspace's own computer can run agents too. In the app, ${settingsPath()} › Machines › Add machine does each of these.`,
          [],
          [
            command("The workspace's own computer, on it", "fleetd machine add --local"),
            command(
              "Another machine, on the workspace's machine",
              "fleetd pair --worker <name>",
              workerReachNote(base) ??
                "It prints one line to run on that machine, which installs fleetd and connects it. Or, over SSH from the workspace: fleetd machine add <ssh host>.",
            ),
          ],
        ),
        part(
          "Android screens (optional)",
          "Android emulators run on any Linux machine with KVM: the first one installs itself. " +
            "iOS simulators are the agents' Mac's: A Mac for agents sets it up.",
          [],
          [],
        ),
      ],
      place: "machines",
      test: "Read each computer's checks",
      ways: [way(undefined, ["*/online", "*/service_manager", "*/as_root"])],
    }),
    // Any one model is enough (D200): Claude by the hub's API key, the owner's subscription or every machine's own
    // login; or Google's or OpenAI's, by the workspace's key or the owner's sign-in.
    step("claude", "accounts", "Connect a model", "Agents think with the model you connect: Claude, Google or OpenAI. One is enough.", { kind: "required" }, {
      parts: [
        part(
          "Sign in with your subscription",
          "In Settings › AI, press Sign in beside Claude, Google Antigravity or OpenAI. Leads and work nobody started run " +
            "on the owner's sign-in; each person's work runs on their own.",
          [],
          [],
        ),
        part(
          "Or use an API key",
          "Press Use an API key beside the company in Settings › AI: the app encrypts it on your device. Leads and work " +
            "nobody started run on it, and machines need no sign-in of their own.",
          [
            link("Claude Console › API keys", "https://console.anthropic.com/settings/keys"),
            link("Google AI Studio › API keys", "https://aistudio.google.com/apikey"),
            link("OpenAI › API keys", "https://platform.openai.com/api-keys"),
          ],
          [value("Key name", name)],
        ),
        part(
          "Or log Claude in on each machine",
          "Each machine's agents use the Claude account logged in there.",
          [],
          [command("On each machine", "claude auth login")],
        ),
      ],
      place: "claude",
      test: "Read each model's last Test and each machine's Claude login",
      ways: [
        way("the workspace's API key", ["hub/claude_key"]),
        way("the owner's subscription", ["hub/claude_owner"]),
        way("each machine's own login", ["*/claude_login"]),
        way("the workspace's OpenAI key", ["hub/openai_key"]),
        way("the owner's ChatGPT sign-in", ["hub/openai_owner"]),
        way("the workspace's Gemini key", ["hub/google_key"]),
        way("the owner's Google sign-in", ["hub/google_owner"]),
      ],
    }),
    // The hub's own GitHub App (D190) first; gh logged in on the hub still works without one.
    step("github", "accounts", "GitHub", "The workspace opens PRs, reads their CI and merges them.", { kind: "before", what: "the first PR" }, {
      parts: [
        part(
          "Create the workspace's GitHub App",
          `On ${settingsPath("Connections")}: one button, nothing to paste. GitHub hands the App's keys straight to the workspace.`,
          [],
          [command("Or on the workspace's machine, from a terminal", "fleetd github-app create")],
        ),
        part(
          "Install it on the repositories fleetd works on",
          "Then each person connects their own GitHub in Settings › Account › GitHub, so the PRs of their orders open as them.",
          [],
          [],
        ),
      ],
      place: "github",
      test: "Check that the App can sign in where it is installed, or ask gh who it is logged in as",
      ways: [way("the workspace's GitHub App", ["hub/github_app"]), way("gh on the workspace's machine", ["hub/gh_auth"])],
    }),
    // 1Password (D235, D313): one vault of its own, holding only what fleetd needs.
    step(
      "onepassword",
      "accounts",
      "1Password",
      "Agents sign in and buy with the logins and card fleetd's service account reads: keep it to one vault of its own.",
      { kind: "before", what: "the first login" },
      {
        parts: [
          part(
            "Make a vault for fleetd",
            "Agents run as you on their machine: they reach your files, gh and ssh, and could read what fleetd's " +
              "1Password service account reads. Keep only the logins agents sign in with and the card a bot buys with " +
              "in this vault, and nothing else of yours.",
            [],
            [value("Vault name", "fleetd"), plain("In it", "Each login agents sign in with, with its website, and the card a bot buys with")],
          ),
          part(
            "Use a low-limit or virtual card",
            "A card in the vault is one an agent on a machine could read. A virtual card with a monthly limit, or a " +
              "card with a low limit, caps what that could cost.",
            [],
            [plain("Card", "A virtual card with a monthly limit, or a low-limit card: never your main card")],
          ),
          part(
            "Make a service account that reads only that vault",
            "1Password can't change a service account's vaults once it's made: for one that reads more, make a new " +
              "one, paste its token, and revoke the old one on Your service accounts.",
            [link("Make a service account", ONEPASSWORD_NEW), link("Your service accounts", ONEPASSWORD_ACCOUNTS)],
            [value("Name", name), plain("Vaults", "Only fleetd's vault, with read access")],
          ),
        ],
        fieldsNote:
          "Each person pastes their own token (it starts with ops_) in Settings › Account › 1Password; the app encrypts " +
          "it on their device for every machine. Test there lists the vaults it reads.",
        place: "onepassword",
        test:
          "Test your own token on a machine that has it, then read each person's last Test: one vault each. The first " +
          "Test on a machine can take up to 4 minutes while fleetd there installs 1Password's tools",
        ways: [way(undefined, ["hub/onepassword_vault"])],
      },
    ),
    step(
      "people",
      "people",
      "Invite people",
      "Each person gets their own sign-in and works in the same bots and chats as everyone; you choose who is an admin.",
      { kind: "optional" },
      {
        parts: [
          part(
            "Invite someone",
            "The invite is a link and a code, for one person, good for 7 days. Send it to them yourself. They join at " +
              "the workspace's address, so it needs one their computer reaches: see Where the workspace listens.",
            [],
            [command("On the workspace", "fleetd invite --name <name>", "--role admin for another admin.")],
          ),
        ],
        place: "invites",
        ways: [way(undefined, ["hub/people"])],
      },
    ),
    // A Mac for agents (D298, D309): optional. It joins from the account logged in at its screen.
    step(
      "mac",
      "hub",
      "A Mac for agents",
      "Agents on every machine build, test and drive iOS simulators on one Mac. The Mac only lends them its tools and " +
        "runs no agents itself; it joins from the account logged in at its screen.",
      { kind: "optional" },
      {
        parts: [
          part(
            "Xcode, once",
            "In Terminal on the Mac, in the account it joins from (yours is fine). Xcode itself comes from the App " +
              "Store, and an iOS simulator runtime with xcodebuild -downloadPlatform iOS. Without Xcode yet, the Mac " +
              "still joins: only iOS simulators wait, and its Xcode check says what to do. CocoaPods (for pod install " +
              "and expo prebuild) comes from Homebrew: brew install cocoapods; its tools check gives the exact line, " +
              "Homebrew's own install first where there is none.",
            [],
            [command("In Terminal on the Mac", MAC_ADMIN_BLOCK, "Each line says why. It never pipes anything from the network into sudo.")],
          ),
          part(
            "Join, at the Mac's screen",
            "Paste the join line in Terminal on the Mac, logged in at its screen: macOS lets fleetd run only inside " +
              "that login, so su and ssh won't do. It installs fleetd for that account and joins as the agents' Mac: a " +
              `tool every bot's agents use, which runs no claude and no lead and takes no secret. ${settingsPath()} › ` +
              "Machines › Add machine › A Mac for agents makes the line with its one-time code; if this Mac runs fleetd " +
              "already, give it that machine's name, and the line replaces it. After a restart, log that account in " +
              "again: with FileVault on, macOS logs no one in by itself.",
            [],
            [
              command(
                "In Terminal, logged in at the Mac's screen",
                `curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=<code> sh -s -- --join ${base} --machine-id mac${macFlags(version)}`,
                `Or on the workspace's machine: fleetd pair --worker mac, then add${macFlags(version)} to the line it prints.`,
              ),
            ],
          ),
          part(
            "Two clicks at the Mac",
            "Turn on fleetd in Accessibility and in Screen Recording, so agents can drive the Mac's apps and you can " +
              "watch them. Joining opens each pane and waits for it, and fleetd restarts itself within seconds to " +
              "use each permission. macOS may ask for an administrator's name and password: type it in that System " +
              "Settings dialog at the Mac itself, never through fleetd's view of its screen. macOS asks again from time " +
              "to time; the check says when.",
            [],
            [
              command(
                "Accessibility, at the Mac",
                'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"',
                "In Terminal there: it opens the pane. Turn on fleetd there.",
              ),
              command(
                "Screen Recording, at the Mac",
                'open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"',
                "The same for Screen Recording.",
              ),
            ],
          ),
          part(
            "A Mac that runs fleetd already",
            "Give the join line the name it has, in the same account, and it becomes the agents' Mac in place, keeping " +
              "its history. Let the agents running there finish (or stop them) first. Joined under another name or from " +
              "another account, the old machine stays until you remove it: the Mac's checks say so, and how.",
            [],
            [
              command(
                "On the workspace, for an old machine under another name",
                "fleetd machine remove <old name>",
                "Where it ran in another account on the Mac, stop it there too: launchctl bootout gui/$(id -u)/sh.fleetd.node",
              ),
            ],
          ),
          part(
            "Optional: a user of its own for agents",
            "Agents act as the account fleetd runs in, so they can read what it can. To keep them out of yours, make " +
              "a standard user for them, log in as it at the Mac's screen, and join from there instead.",
            [],
            [
              command(
                "In your own (admin) account's Terminal",
                MAC_USER_BLOCK,
                "sysadminctl asks for the new user's password, which you keep; agents never get it.",
              ),
            ],
          ),
        ],
        place: "machines",
        test: "Read the Mac's checks, which fleetd there runs every 30 seconds (its permissions more often while one is off)",
        // The hub's own too: no other node on the same computer (doctor/checks.rs).
        ways: [{ checks: [...MAC_CHECKS.map((id) => `*/mac_${id}`), "*/mac_one_node"] }],
      },
    ),
  ];
}

/** How bad a check's status is: ok, then unknown ("not set up"), warn, fail. */
export const rank = (s: DoctorStatus): number => ({ ok: 0, unknown: 1, warn: 2, fail: 3 })[s as string] ?? 1;

/** Whether a way's check pattern (`hub/<name>`, or `*` then `/<name>` for every machine) names this check id (setup.rs `matches_check`). */
export function matchesCheck(pattern: string, id: string): boolean {
  if (!pattern.startsWith("*/")) return pattern === id;
  const name = pattern.slice(2);
  const slash = id.indexOf("/");
  return !id.startsWith("hub/") && slash >= 0 && id.slice(slash + 1) === name;
}

/** One way's status, and the check that decides it: the worst of its checks. */
function readWay(w: SetupWay, checks: DoctorCheck[]): [SetupStatus, DoctorCheck | undefined] {
  let worst: DoctorCheck | undefined;
  for (const c of checks) {
    if (!w.checks.some((p) => matchesCheck(p, c.id))) continue;
    if (worst === undefined || rank(worst.status) < rank(c.status)) worst = c;
  }
  const status: SetupStatus =
    worst === undefined || worst.status === "unknown" ? "todo" : worst.status === "ok" ? "done" : "look";
  return [status, worst];
}

/**
 * Steps whose Claude ways are in the order the hub uses them, the first set up the one that runs (claude_accounts
 * `runsOn`: the hub's key, else the owner's subscription, else each machine's login). A machine logged in doesn't
 * make a failing hub key work; a working OpenAI or Google does make the Model step done.
 */
const FIRST_SET_UP_RUNS = new Set<SetupStepId>(["claude"]);

/** Each step's status is its best way's: one way done is enough, else one set up but failing wants a look, else to do.
 * A step of {@link FIRST_SET_UP_RUNS} reads only its first Claude way that is set up, beside its other ways. */
export function read(steps: HubSetupStep[], checks: DoctorCheck[]): HubSetupStep[] {
  return steps.map((step) => {
    let reads = step.ways.map((w) => [w, ...readWay(w, checks)] as const);
    if (FIRST_SET_UP_RUNS.has(step.id)) {
      // Claude's ways in the order the hub uses them: the first set up is the one that runs. Another company's
      // connected is a model too, whatever Claude's say.
      const claude = reads.filter(([w]) => w.checks.every((c) => c.includes("claude")));
      const runs = claude.find(([, status]) => status !== "todo");
      if (runs) reads = [runs, ...reads.filter((r) => !claude.includes(r))];
    }
    let best: (typeof reads)[number] | undefined;
    for (const s of ["done", "look", "todo"] as const) {
      best = reads.find(([, status]) => status === s);
      if (best) break;
    }
    const check = best?.[2] ?? reads.find(([, , c]) => c !== undefined)?.[2];
    const status = best?.[1] ?? "todo";
    const out: HubSetupStep = { ...step, status };
    if (step.ways.length > 1 && best && best[1] !== "todo" && best[0].label !== undefined) out.way = best[0].label;
    if (check) out.said = check.message;
    if (status === "look") out.failing = check?.status === "fail";
    if (check?.fix && status !== "done") out.fix = check.fix;
    return out;
  });
}

/**
 * GitHub is needed only before the first PR: on a hub with no project of code yet no PR can open, so gh logged out
 * there is GitHub not set up yet, "todo", not failing. Once a project exists, it fails as the doctor says.
 */
export function beforeFirstUse(checks: DoctorCheck[], codeProjects: number): DoctorCheck[] {
  if (codeProjects > 0) return checks;
  return checks.map((c) => (c.id === "hub/gh_auth" && c.status === "fail" ? { ...c, status: "unknown" } : c));
}

/** setup.rs `HubSetupStep::required_left`. */
export const requiredLeft = (s: HubSetupStep) =>
  s.need.kind === "required" && (s.status === "todo" || (s.status === "look" && s.failing === true));
