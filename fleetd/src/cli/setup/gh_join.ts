// gh on a machine that joins a workspace: the node clones a bot's private repo through gh's login (node/actions/
// clone.ts), and a joined machine gets no GitHub App token. Without gh, adding a private repo failed with "could not
// read Username" after the person had already connected GitHub (launch sweep, blocker 4). So the join puts GitHub's
// own gh release in ~/.local/bin when the machine has none, or one too old for the merge train, with no root needed,
// and offers `gh auth login` while a person is at the terminal. Nothing here stops the join: a step that can't be done
// is left on the list with its fix line. A machine that joined without gh (its workspace had no GitHub repo then)
// gets it from the same installer at its first need (node/runner/gh_first.ts).
import { notingFile } from "../../shared/installed.ts";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminal } from "../tty.ts";
import type { Checklist } from "./checklist.ts";

/** The gh the join installs: GitHub's own release, checked against its checksums file. */
export const GH_VERSION = "2.106.0";
/** The oldest gh fleetd works with: the first with `gh pr update-branch`, which the merge train runs with --rebase. */
export const GH_FLOOR = "2.53.0";
const TITLE = "gh";

/** `gh --version`'s version ("gh version 2.45.0 (2024-…)" → "2.45.0"); undefined when it printed none. */
export const ghVersionOf = (printed: string) => /gh version (\d+\.\d+\.\d+)/.exec(printed)?.[1];

/** Whether version `a` is older than `b` (both x.y.z). */
export function older(a: string, b: string): boolean {
  const [x, y] = [a.split(".").map(Number), b.split(".").map(Number)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/** The release file for this machine, or undefined where GitHub ships no gh build fleetd installs. */
export function ghAsset(platform: string, arch: string, version = GH_VERSION): { name: string; zip: boolean } | undefined {
  const a = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (a === undefined) return undefined;
  if (platform === "linux") return { name: `gh_${version}_linux_${a}.tar.gz`, zip: false };
  if (platform === "darwin") return { name: `gh_${version}_macOS_${a}.zip`, zip: true };
  return undefined;
}

/** The command a person runs to log gh in, with the flags that skip gh's questions this machine has one answer to. */
export const ghLoginArgs = ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"];

export type GhDeps = {
  /** The gh this machine runs (on PATH, else ~/.local/bin), and its `--version`'s first line; undefined: none. */
  find(): { bin: string; printed: string } | undefined;
  /** Puts GitHub's gh release at ~/.local/bin/gh: its path, else why not. */
  install(): Promise<{ bin: string } | { why: string }>;
  /** Whether `bin` is logged in to github.com, and as whom. */
  status(bin: string): { ok: boolean; account?: string };
  /** Runs `bin auth login` with the terminal: true once it ended well. */
  login(bin: string): boolean;
};

/**
 * gh, current and logged in, on a machine joining a workspace, as far as it can be done here. `offer` asks the person
 * at the terminal whether to log in now; it answers false when nobody is there.
 */
export async function ensureGh(list: Checklist, offer: (prompt: string) => Promise<boolean>, deps: GhDeps = realGh()): Promise<void> {
  let found = deps.find();
  const version = found === undefined ? undefined : ghVersionOf(found.printed);
  if (found === undefined || version === undefined || older(version, GH_FLOOR)) {
    list.start(`Installing gh ${GH_VERSION}`);
    const got = await deps.install();
    if ("why" in got) {
      const had = found === undefined ? "isn't installed" : `${version ?? "this version"} is older than fleetd needs (${GH_FLOOR})`;
      list.warn(TITLE, `${had}, and fleetd couldn't install it: ${got.why}. Bots on this machine can't add private repos until it is`, "install gh from https://cli.github.com, then run gh auth login");
      return;
    }
    list.done(`Installing gh ${GH_VERSION}`, `at ${got.bin.replace(home(), "~")}: bots on this machine clone private repos through it`);
    found = { bin: got.bin, printed: `gh version ${GH_VERSION}` };
  }
  const bin = found.bin;
  let s = deps.status(bin);
  if (!s.ok && (await offer("Log gh in to GitHub now, so bots on this machine can add your private repos?"))) {
    deps.login(bin);
    s = deps.status(bin);
  }
  if (s.ok) {
    list.done(TITLE, s.account === undefined ? "logged in: bots here can add your private repos" : `logged in as ${s.account}: bots here can add your private repos`);
    return;
  }
  list.todo(TITLE, "not logged in", "log gh in so bots on this machine can add private repos", `${bin} ${ghLoginArgs.slice(0, 2).join(" ")}`);
}

const home = () => process.env.HOME ?? "";
export const localBin = (h = home()) => join(h, ".local", "bin");

function run(argv: string[]): { code: number; out: string } {
  try {
    const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    return { code: r.exitCode ?? 1, out: `${r.stdout.toString()}\n${r.stderr.toString()}` };
  } catch {
    return { code: 127, out: "" };
  }
}

/** The machine's own gh, and GitHub's download of it. */
export function realGh(): GhDeps {
  return {
    find() {
      const local = join(localBin(), "gh");
      for (const bin of [Bun.which("gh"), existsSync(local) ? local : null]) {
        if (bin === null) continue;
        const r = run([bin, "--version"]);
        if (r.code === 0) {
          const printed = r.out.split("\n")[0] ?? "";
          // A gh too old on PATH still loses to a current one fleetd put in ~/.local/bin.
          const v = ghVersionOf(printed);
          if (bin !== local && v !== undefined && older(v, GH_FLOOR) && existsSync(local)) continue;
          return { bin, printed };
        }
      }
      return undefined;
    },
    install: () => installGh(process.platform, process.arch),
    status(bin) {
      const r = run([bin, "auth", "status", "--hostname", "github.com"]);
      return r.code === 0 ? { ok: true, ...accountOf(r.out) } : { ok: false };
    },
    login(bin) {
      try {
        return Bun.spawnSync([bin, ...ghLoginArgs], { stdio: [terminal(), "inherit", "inherit"] }).exitCode === 0;
      } catch {
        return false;
      }
    },
  };
}

const accountOf = (out: string) => {
  const a = /account (\S+)/.exec(out)?.[1];
  return a === undefined ? {} : { account: a };
};

/** The sha256 the release's checksums file gives `name`. */
export const checksumFor = (sums: string, name: string) =>
  sums
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find((p) => p[1] === name)?.[0];

export async function installGh(platform: string, arch: string): Promise<{ bin: string } | { why: string }> {
  const asset = ghAsset(platform, arch);
  if (asset === undefined) return { why: `GitHub has no gh build fleetd installs for ${platform}-${arch}` };
  const base = `https://github.com/cli/cli/releases/download/v${GH_VERSION}`;
  const scratch = mkdtempSync(join(tmpdir(), "fleetd-gh-"));
  try {
    const [file, sums] = await Promise.all([fetch(`${base}/${asset.name}`), fetch(`${base}/gh_${GH_VERSION}_checksums.txt`)]);
    if (!file.ok || !sums.ok) return { why: `GitHub answered ${file.ok ? sums.status : file.status} for gh ${GH_VERSION}` };
    const bytes = new Uint8Array(await file.arrayBuffer());
    const want = checksumFor(await sums.text(), asset.name);
    const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (want === undefined || want !== got) return { why: `the download of gh ${GH_VERSION} didn't match its checksum` };
    const archive = join(scratch, asset.name);
    writeFileSync(archive, bytes);
    const unpacked = asset.zip ? run(["ditto", "-x", "-k", archive, scratch]) : run(["tar", "-xzf", archive, "-C", scratch]);
    const inner = join(scratch, asset.name.replace(/\.(tar\.gz|zip)$/, ""), "bin", "gh");
    if (unpacked.code !== 0 || !existsSync(inner)) return { why: `gh ${GH_VERSION}'s archive didn't unpack` };
    const dir = localBin();
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, "gh");
    const installed = notingFile(bin);
    // Copied beside it first, then moved in whole: the scratch folder may be on another disk.
    copyFileSync(inner, `${bin}.new`);
    chmodSync(`${bin}.new`, 0o755);
    renameSync(`${bin}.new`, bin);
    installed();
    return { bin };
  } catch (error) {
    return { why: (error as Error).message };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
