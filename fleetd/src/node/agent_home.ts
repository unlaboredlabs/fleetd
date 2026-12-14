// An agent's own home on a person's own machine.
//
// A session that runs on the machine itself (place/process.ts) is started by the node, whose HOME is the home of the
// person who set the machine up. Until this, an agent's commands ran with that HOME too, so every program's default
// data folder (`~/.<app>`, `~/.local/share/<app>`, `~/.config/<app>`) was the person's own: a test or a dev run of an
// app the person also uses opened, and migrated, the person's real data.
//
// So an agent's commands get a HOME of the agent's own, `<node home>/homes/<its scratch dir's name>`, kept and removed
// with its scratch dir. What a program keeps under `~` by default is then the agent's alone. Nothing is fenced: the
// agent still reads and writes wherever the person can, by full path. The person's developer tools keep working
// because their folders are linked into the agent's home by name (LINKED): the sign-ins and settings of git, GitHub
// and the package registries, the toolchains and their caches. A folder not named there is not linked, since nothing
// tells a tool's folder from an app's data by its path; the agent's brief says where the person's home is
// (`briefLine`), for the rare thing it needs from there.
//
// The harness itself (claude, agy) keeps the person's HOME, where its login and settings are, as do the MCP servers
// the person configured.
//
// On a Mac, Foundation finds the home through the account, not HOME, so a native program's
// `~/Library/Application Support` stayed the person's with HOME alone: CFFIXED_USER_HOME names the agent's home to it
// too (`homeVars`). The keychain is found through HOME: `Library/Keychains` is linked, so a sign-in kept there (git's,
// GitHub's, a model CLI's, a signing identity) is found as before, as are Xcode's folders and the simulators
// (`Library/Developer`). A `mac run` job on the agents' Mac gets the same (mac_tool/host.ts `jobEnv`).
import { existsSync, lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { nowIso } from "./util.ts";

/** What of the person's home an agent's own home links to, where the person has it: developer tools' folders only,
 * never an app's data. */
export const LINKED = [
  // The person's shell setup, which puts their toolchains on the PATH of a login shell (a preview server's).
  ".profile",
  ".bash_profile",
  ".bash_login",
  ".bashrc",
  ".zshenv",
  ".zprofile",
  ".zshrc",
  // git, GitHub and SSH: identity, settings and sign-ins.
  ".gitconfig",
  ".git-credentials",
  ".gitignore",
  ".gitignore_global",
  ".config/git",
  ".config/gh",
  ".ssh",
  ".gnupg",
  ".netrc",
  // Package registries' and cloud CLIs' settings and sign-ins.
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".config/pip",
  ".docker",
  ".aws",
  ".azure",
  ".kube",
  ".config/gcloud",
  // Toolchains, what they installed for the user, and their caches.
  ".cargo",
  ".rustup",
  ".bun",
  ".deno",
  ".nvm",
  ".volta",
  ".pyenv",
  ".rbenv",
  ".asdf",
  ".sdkman",
  ".conda",
  ".condarc",
  "miniconda3",
  "go",
  ".gradle",
  ".m2",
  ".dotnet",
  ".nuget",
  ".gem",
  ".bundle",
  ".pub-cache",
  ".android",
  "Android",
  ".local/bin",
  ".local/lib",
  ".local/pipx",
  ".local/share/pipx",
  ".local/share/pnpm",
  ".local/share/uv",
  ".local/share/mise",
  ".local/share/fnm",
  ".config/mise",
  ".cache",
  ".npm",
  ".pnpm-store",
  ".swiftpm",
  ".cocoapods",
  // Deploy and service CLIs' sign-ins.
  ".expo",
  ".fly",
  ".wrangler",
  ".config/.wrangler",
  ".config/configstore",
  ".config/stripe",
  ".config/op",
  ".supabase",
  ".terraform.d",
  ".pulumi",
  ".local/share/com.vercel.cli",
  // A Mac's: the keychain, Xcode's folders and the simulators, the Android SDK, and the tools' caches.
  "Library/Keychains",
  "Library/Developer",
  "Library/MobileDevice",
  "Library/Android",
  "Library/Caches",
  "Library/org.swift.swiftpm",
  "Library/pnpm",
  "Library/Application Support/com.vercel.cli",
  // The model CLIs' and fleetd's own folders.
  ".claude",
  ".claude.json",
  ".codex",
  ".gemini",
  ".fleetd",
];

/** Whether sessions on this machine itself get a home of their own (see the header): on Linux and on a Mac. */
export const agentHomesHere = (platform: NodeJS.Platform = process.platform) => platform === "linux" || platform === "darwin";

/** Where the agent whose scratch dir is `tmp/<name>` has its home. */
export const agentHomeDir = (nodeHome: string, name: string) => join(nodeHome, "homes", name);

const there = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Makes the agent's home at `dir` (0700) and links the person's developer tools' folders into it: each LINKED entry
 * the person's home `userHome` has and the agent's doesn't yet, so what the agent put there itself stays, and a tool
 * the person installed since is found at the agent's next start. Returns `dir`; throws when it can't be made. */
export function prepareAgentHome(dir: string, userHome: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const rel of LINKED) {
    const from = join(userHome, rel);
    const to = join(dir, rel);
    if (!existsSync(from) || there(to)) continue;
    try {
      mkdirSync(dirname(to), { recursive: true });
      symlinkSync(from, to);
    } catch (error) {
      console.warn(`${nowIso()} WARN an agent's home has no link to the person's ${rel}: ${(error as Error).message}`);
    }
  }
  return dir;
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** The variables that name `home` as a program's home: HOME, and on a Mac CFFIXED_USER_HOME for Foundation. */
export const homeVars = (home: string, platform: NodeJS.Platform = process.platform): Record<string, string> =>
  platform === "darwin" ? { HOME: home, CFFIXED_USER_HOME: home } : { HOME: home };

/** What runs ahead of each command of a session whose home is `home` (its `env.sh`): that home as its home, with no
 * XDG folder left naming another, and its own `~/.local/bin` last on the PATH, behind fleetd's own programs. */
export const agentHomeEnv = (home: string, platform: NodeJS.Platform = process.platform): string =>
  Object.entries(homeVars(home, platform)).map(([k, v]) => `export ${k}=${quote(v)}\n`).join("") +
  `unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME\n` +
  `export PATH="$PATH:$HOME/.local/bin"\n`;

/** Names the agent's home to a session host whose commands source no `env.sh` (Codex's): its monitors run in it. */
export const SHELL_HOME_ENV = "FLEETD_SHELL_HOME";

/** What a worker's brief says about its home. */
export const briefLine = (userHome: string): string =>
  `- Your commands run with a HOME of your own, not the person's: what a program keeps under ~ by default (its data, its settings) is yours alone, and goes with your scratch files. The person's git, GitHub, registry and toolchain folders are linked into it, so those work as theirs. Anything else of theirs is under ${userHome}: name it by its full path, and never point a test or a dev run at the person's own data there.\n`;
