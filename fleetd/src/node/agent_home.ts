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
// The person's shell setup (`.profile`, `.zshenv` and the like) puts their toolchains on a login shell's PATH, and
// names its own files by `$HOME`: each is read through a file of the agent's home that names the person's home for as
// long as it runs (`SETUP`), so a login shell in the agent's home (a preview server's, a `mac run` job's, the agent's
// own `bash -l`) finds the same tools. And no XDG folder variable is left naming another home, whoever set it: the
// machine's file, the person's shell setup or a bot's variable (`intoHome`, `agentHomeEnv`, `NO_XDG`).
//
// On a Mac, Foundation finds the home through the account, not HOME, so a native program's
// `~/Library/Application Support` stayed the person's with HOME alone: CFFIXED_USER_HOME names the agent's home to it
// too (`homeVars`). The keychain is found through HOME: `Library/Keychains` is linked, so a sign-in kept there (git's,
// GitHub's, a model CLI's, a signing identity) is found as before, as are Xcode's folders and the simulators
// (`Library/Developer`). A `mac run` job on the agents' Mac gets the same (mac_tool/host.ts `jobEnv`).
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nowIso } from "./util.ts";

/** What of the person's home an agent's own home links to, where the person has it: developer tools' folders only,
 * never an app's data. */
export const LINKED = [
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
  // Their caches by name, never `.cache` whole: an app keeps files of its own there too.
  ...["pip", "uv", "pnpm", "yarn", "go-build", "deno", "node", "node-gyp", "electron", "electron-builder", "ms-playwright", "puppeteer", "Cypress", "pre-commit", "pypoetry", "ccache", "sccache", "bazel", "bazelisk", "coursier", "mise", "zig", "gh", "huggingface"].map((c) => `.cache/${c}`),
  ".npm",
  ".pnpm-store",
  ".swiftpm",
  ".cocoapods",
  // Deploy and service CLIs' sign-ins.
  ".expo",
  ".fly",
  ".wrangler",
  ".config/.wrangler",
  ".config/configstore/firebase-tools.json",
  ".config/stripe",
  ".config/op",
  ".supabase",
  ".terraform.d",
  ".pulumi",
  ".local/share/com.vercel.cli",
  // A Mac's: the keychain, Xcode's folders and the simulators, the Android SDK, and the tools' caches by name.
  "Library/Keychains",
  "Library/Developer",
  "Library/MobileDevice",
  "Library/Android",
  ...["pip", "uv", "pnpm", "Yarn", "go-build", "deno", "node-gyp", "electron", "electron-builder", "ms-playwright", "Cypress", "pypoetry", "ccache", "Mozilla.sccache", "bazelisk", "Coursier", "Homebrew", "CocoaPods", "org.swift.swiftpm", "org.carthage.CarthageKit", "com.apple.dt.Xcode"].map((c) => `Library/Caches/${c}`),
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

/** The person's shell setup files, each read through a file of the agent's home (`setupFile`). */
export const SETUP = [".profile", ".bash_profile", ".bash_login", ".bashrc", ".zshenv", ".zprofile", ".zshrc", ".zlogin"];

/** The XDG folder variables: none is left set for an agent's command, so each folder is the one in its own home. */
export const NO_XDG = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** What the agent's home has in place of the person's shell setup file `rel`: it reads theirs with their home as HOME,
 * so what that names by `$HOME` or `~` (a file it sources, a toolchain's folder) is found, and gives the agent's back. */
const setupFile = (userHome: string, rel: string) =>
  `# fleetd: the person's own ${rel}, read with their home as HOME; this home is HOME again after it.\n` +
  `_fleetd_home=$HOME\nHOME=${quote(userHome)}\n. ${quote(join(userHome, rel))}\nHOME=$_fleetd_home\nunset _fleetd_home ${NO_XDG.join(" ")}\n`;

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
 * the person installed since is found at the agent's next start. Their shell setup is read through files of its own
 * (`SETUP`). Returns `dir`; throws when it can't be made. */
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
  for (const rel of SETUP) {
    const to = join(dir, rel);
    if (!existsSync(join(userHome, rel)) || there(to)) continue;
    try {
      writeFileSync(to, setupFile(userHome, rel), { mode: 0o600 });
    } catch (error) {
      console.warn(`${nowIso()} WARN an agent's home doesn't read the person's ${rel}: ${(error as Error).message}`);
    }
  }
  return dir;
}

/** The variables that name `home` as a program's home: HOME, and on a Mac CFFIXED_USER_HOME for Foundation. */
export const homeVars = (home: string, platform: NodeJS.Platform = process.platform): Record<string, string> =>
  platform === "darwin" ? { HOME: home, CFFIXED_USER_HOME: home } : { HOME: home };

/** Makes `home` the home of the command whose environment `env` is: its home's variables, and no XDG folder variable
 * naming another. Returns `env`. */
export function intoHome<E extends Record<string, string | undefined>>(env: E, home: string, platform: NodeJS.Platform = process.platform): E {
  Object.assign(env, homeVars(home, platform));
  for (const k of NO_XDG) delete env[k];
  return env;
}

/** What runs ahead of each command of a session whose home is `home` (its `env.sh`): that home as its home, with no
 * XDG folder left naming another, and its own `~/.local/bin` last on the PATH, behind fleetd's own programs. */
export const agentHomeEnv = (home: string, platform: NodeJS.Platform = process.platform): string =>
  Object.entries(homeVars(home, platform)).map(([k, v]) => `export ${k}=${quote(v)}\n`).join("") +
  `unset ${NO_XDG.join(" ")}\n` +
  `export PATH="$PATH:$HOME/.local/bin"\n`;

/** What runs after the bot's and the order's variables in that `env.sh`: an XDG folder one of them names is not kept
 * either, so a data folder is the one in the agent's home whatever a variable said. */
export const agentHomeEnvLast = `unset ${NO_XDG.join(" ")}\n`;

/** Names the agent's home to a session host whose commands source no `env.sh` (Codex's): its monitors run in it. */
export const SHELL_HOME_ENV = "FLEETD_SHELL_HOME";

/** What a worker's brief says about its home. */
export const briefLine = (userHome: string): string =>
  `- Your commands run with a HOME of your own, not the person's: what a program keeps under ~ by default (its data, its settings) is yours alone, and goes with your scratch files. The person's git, GitHub, registry and toolchain folders are linked into it, so those work as theirs. Anything else of theirs is under ${userHome}: name it by its full path, and never point a test or a dev run at the person's own data there.\n`;
