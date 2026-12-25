// A session's Chrome: Playwright's headless shell from the node's own
// install (installed at a pinned Playwright release where it is missing), with its DevTools pipe on fds 3 and 4 and no
// debugging port. `sh` moves the pipe there from the stdin and stdout the node holds. A warm pool keeps one launched
// for the next session. Each session takes a process of its own with a fresh, empty profile, and both are thrown away
// when it ends.
//
// A project's lead is the exception (D221, D310): each project keeps one profile of its own (`Kept`), so the sites it
// signed into stay signed in. It lives under the node's home, is used by one browser at a time, keeps only sign-ins
// (cookies and site storage; no caches, history or saved passwords), and goes when the person forgets its sign-ins or
// deletes the project.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discard, storageAt } from "../storage.ts";
import type { Subprocess } from "bun";
import { Cdp, type Transport } from "./cdp.ts";
import { npmEnv } from "./npm.ts";
import { args, type KeptLease, KEPT_PREFS, type Launched, merge, NOT_KEPT } from "./launch_args.ts";
import { buildUserAgent, hasUserAgentFlag, type HostPlatform, hostPlatformFrom, parseChromeVersion } from "./user_agent.ts";
import { agentScoreLine } from "../oom.ts";
import { keptDir } from "../actions/signins.ts";
import { tmpdir } from "node:os";
import { missingLibrary, retryMs } from "./health.ts";
import { chromeTmp } from "./short_tmp.ts";

export { args, type ChromeHandle, type KeptLease, KEPT_PREFS, type Launched, NOT_KEPT } from "./launch_args.ts";

const LAUNCH_TIMEOUT = 20_000;
const CLOSE_WAIT = 5_000;

/** Cached `--version` lookup per Chrome binary path and macOS version on this machine, so warm pool refills pay nothing. */
const versionCache = new Map<string, string | undefined>();
let localHostCache: HostPlatform | undefined;

function localHostPlatform(): HostPlatform {
  if (localHostCache) return localHostCache;
  let macVersion = "";
  if (process.platform === "darwin") {
    try {
      const out = Bun.spawnSync(["sw_vers", "-productVersion"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      if (out.exitCode === 0) macVersion = out.stdout.toString().trim();
    } catch {}
  }
  localHostCache = hostPlatformFrom(process.platform, process.arch, macVersion);
  return localHostCache;
}

function localChromeVersion(chrome: string): string | undefined {
  const cached = versionCache.get(chrome);
  if (cached !== undefined) return cached;
  let version: string | undefined;
  try {
    const out = Bun.spawnSync([chrome, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    if (out.exitCode === 0) version = parseChromeVersion(out.stdout.toString());
  } catch {}
  if (version !== undefined) versionCache.set(chrome, version);
  return version;
}
/** The Playwright release whose browser and ffmpeg builds the node installs. */
export const PLAYWRIGHT_VERSION = "1.64.1";

/** Where the browser builds live: Playwright's own PLAYWRIGHT_BROWSERS_PATH where the node's environment names one, a
 * cache on disk that throwaway fleets (the labs) share so a new node home doesn't download Chrome again, else the
 * node's own dir. */
export const installDir = (home: string, env: Record<string, string | undefined> = process.env) => {
  const shared = env.PLAYWRIGHT_BROWSERS_PATH;
  // "0" is Playwright's "inside the package", which an npx install has none of.
  return shared && shared !== "0" ? shared : join(home, "browser", "ms-playwright");
};
/** The temp dir of an install in progress, beside the install itself. */
export const installTmp = (home: string) => join(home, "browser", "install-tmp");

/** Playwright's installer, its builds going to `root` and its downloads to `tmp`: a temp dir of the install's own on
 * disk, never a /tmp held in memory (a 120 MB zip). */
export function installCommand(root: string, tmp: string): { cmd: string[]; env: Record<string, string> } {
  return {
    cmd: ["npx", "--yes", `playwright@${PLAYWRIGHT_VERSION}`, "install", "chromium", "ffmpeg"],
    env: { PLAYWRIGHT_BROWSERS_PATH: root, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
  };
}

/** Installs the pinned builds with Playwright's own installer, which checks their downloads. Needs Node.js; minutes on
 * a slow link. Throws why it failed. */
export async function install(home: string): Promise<void> {
  const root = installDir(home);
  mkdirSync(root, { recursive: true });
  // One a killed install left is cleared first.
  const tmp = installTmp(home);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const { cmd, env } = installCommand(root, tmp);
  try {
    let child: Subprocess<"ignore", "ignore", "pipe">;
    try {
      child = Bun.spawn(cmd, { env: { ...npmEnv(home), ...env }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    } catch (e) {
      throw new Error(`cannot run npx (Node.js) to install the browser: ${(e as Error).message}`);
    }
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`installing the browser failed: ${[...err].slice(-500).join("")}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The newest `<prefix>-<revision>` directory under `root` that finished installing. */
function newest(root: string, prefix: string): string | undefined {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return undefined;
  }
  return entries
    .map((name) => ({ name, revision: Number(name.startsWith(`${prefix}-`) ? name.slice(prefix.length + 1) : Number.NaN) }))
    .filter((e) => Number.isInteger(e.revision) && existsSync(join(root, e.name, "INSTALLATION_COMPLETE")))
    .sort((a, b) => b.revision - a.revision)
    .map((e) => join(root, e.name))[0];
}

/** Playwright's full Chromium (Chrome for Testing) in an install directory. */
export function findChrome(root: string): string | undefined {
  const dir = newest(root, "chromium");
  if (!dir) return undefined;
  return [
    join(dir, "chrome-linux64", "chrome"),
    join(dir, "chrome-linux", "chrome"),
    join(dir, "chrome-linux-arm64", "chrome"),
    join(dir, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
    join(dir, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
  ].find((bin) => existsSync(bin));
}


/** The pipe over the child's stdin (Chrome's fd 3) and stdout (its fd 4), NUL-framed. */
function childTransport(child: Subprocess<"pipe", "pipe", "pipe">): Transport {
  let onMessage: (text: string) => void = () => {};
  const closes: (() => void)[] = [];
  let open = true;
  void (async () => {
    let buffered = Buffer.alloc(0);
    for await (const chunk of child.stdout) {
      buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk]);
      for (let at = buffered.indexOf(0); at >= 0; at = buffered.indexOf(0)) {
        const frame = buffered.subarray(0, at).toString("utf8");
        buffered = buffered.subarray(at + 1);
        onMessage(frame);
      }
    }
    open = false;
    for (const fn of closes.splice(0)) fn();
  })();
  return {
    send(text) {
      if (!open) return false;
      // A Chrome that is gone already (a library it lacks) breaks the pipe: its own words say why, not the write's error.
      try {
        child.stdin.write(`${text}\0`);
        void Promise.resolve(child.stdin.flush()).catch(() => {});
        return true;
      } catch {
        return false;
      }
    },
    onMessage: (fn) => (onMessage = fn),
    onClose: (fn) => closes.push(fn),
    close: () => {
      open = false;
      void child.stdin.end();
    },
  };
}

/** A launched Chrome: its process, profile and pipe. */
export class Browser {
  /** The project's profile it runs on, held until it is gone. */
  lease: KeptLease | undefined;
  /** Settles once its Chrome exited, however it went. */
  readonly exited: Promise<unknown>;

  constructor(
    readonly child: Subprocess<"pipe", "pipe", "pipe">,
    readonly profile: string,
    readonly cdp: Cdp,
    /** A fresh profile, deleted with the browser; a kept one stays, pruned. */
    readonly throwaway = true,
    readonly platform?: HostPlatform,
  ) {
    this.exited = child.exited;
  }

  /** Whether it still runs. */
  alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null && !this.cdp.isClosed();
  }

  /**
   * Closes it, and its whole process group if it doesn't go within CLOSE_WAIT: a Chrome on a kept profile is asked to
   * close first, so it writes out the cookies it holds in memory. Its fresh profile goes; a kept one keeps only what
   * it keeps, and its lease is let go.
   */
  async close(): Promise<void> {
    await Promise.race([this.cdp.call(undefined, "Browser.close").catch(() => {}), Bun.sleep(CLOSE_WAIT)]);
    const exited = await Promise.race([this.child.exited.then(() => true), Bun.sleep(CLOSE_WAIT).then(() => false)]);
    if (!exited) {
      // Only its own group: the process group `sh` and Chrome started in.
      try {
        process.kill(-this.child.pid, "SIGKILL");
      } catch {
        this.child.kill("SIGKILL");
      }
      await this.child.exited;
    }
    this.cdp.shut();
    try {
      await (this.throwaway ? discard(this.profile) : pruneKept(this.profile));
    } finally {
      this.lease?.release();
      this.lease = undefined;
    }
  }
}

/** Launches Chrome on a fresh profile under `profiles`, or on `kept` (a project's), with `extra` flags, and waits until
 * it answers on its pipe. */
export async function launch(chrome: string, profiles: string, sandboxed: boolean, kept?: string, extra: string[] = []): Promise<Browser> {
  let profile: string;
  if (kept) {
    await readyKept(kept);
    profile = kept;
  } else {
    await mkdir(profiles, { recursive: true, mode: 0o700 });
    profile = await mkdtemp(join(profiles, "profile-"));
    storageAt(profile)?.claim(profile, "profile", `chrome:${profile}`);
  }
  const host = localHostPlatform();
  const version = localChromeVersion(chrome);
  const flags =
    version && !hasUserAgentFlag(extra)
      ? [`--user-agent=${buildUserAgent(version, host).userAgent}`, ...extra]
      : extra;
  let child: Subprocess<"pipe", "pipe", "pipe">;
  try {
    // At the agent OOM score, so memory pressure takes the browser before the node (oom.ts).
    child = Bun.spawn(["/bin/sh", "-c", `${agentScoreLine()}exec "$0" "$@" 3<&0 4>&1 </dev/null >/dev/null`, chrome, ...args(chrome, profile, sandboxed, flags)], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      env: { ...process.env, ...chromeTmp(tmpdir()) },
    });
  } catch (e) {
    if (!kept) void discard(profile);
    throw new Error(`cannot start ${chrome}: ${(e as Error).message}`);
  }
  // Keep draining stderr, or Chrome blocks once the pipe fills; its first lines say why a launch failed.
  const said: string[] = [];
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      for (const line of decoder.decode(chunk).split("\n")) if (line && said.length < 5) said.push(line);
    }
  })();
  const browser = new Browser(child, profile, new Cdp(childTransport(child)), !kept, host);
  const ready = await Promise.race([
    browser.cdp.call(undefined, "Browser.getVersion").then(
      () => true,
      () => false,
    ),
    Bun.sleep(LAUNCH_TIMEOUT).then(() => false),
  ]);
  if (!ready) {
    await browser.close();
    throw new Error(`Chrome did not answer on its pipe${said.length ? `: ${said.join(" / ")}` : ""}`);
  }
  return browser;
}


/**
 * Launched browsers waiting for a session (chrome.rs `Pool`): taking one costs no launch, and the pool starts a new one
 * behind it. A host that refuses Chrome's sandbox (no user namespaces, as Ubuntu's AppArmor has it) gets
 * `--no-sandbox` from then on, with a warning, unless node.json requires the sandbox.
 */
export class Pool<B extends Launched = Launched> {
  private readonly ready: B[] = [];
  private filling = false;
  private noSandbox = false;
  /** Why the launches since the last one that worked failed, and how many did. */
  failing: { why: string; times: number } | undefined;
  /** Whether a browser started here at all. */
  started = false;
  /** Told as `failing` or `started` changes. */
  onChange: () => void = () => {};
  private again: ReturnType<typeof setTimeout> | undefined;

  constructor(
    /** Launches one browser, sandboxed or not, on a fresh profile or on `kept`, with `extra` flags. */
    private readonly launchOne: (sandboxed: boolean, kept?: string, extra?: string[]) => Promise<B>,
    readonly size: number,
    /** node.json `browser.sandbox`: true requires it, false turns it off; absent, wherever this host allows it. */
    private readonly sandbox: boolean | undefined = undefined,
  ) {}

  /** Whether the pool's browsers run without Chrome's sandbox: configured so, or this host refused it. */
  unsandboxed(): boolean {
    return this.sandbox === false || this.noSandbox;
  }

  private async launch(kept?: string, extra?: string[]): Promise<B> {
    try {
      const browser = await this.launchAny(kept, extra);
      const news = !this.started || this.failing !== undefined;
      this.started = true;
      this.failing = undefined;
      if (news) this.onChange();
      return browser;
    } catch (e) {
      const why = (e as Error).message;
      if (why !== this.failing?.why) console.warn(`${new Date().toISOString()} WARN the browser didn't start {"error":${JSON.stringify(why)}}`);
      // Tries while the libraries were on their way don't put off the first ones after.
      const before = this.failing && !missingLibrary(this.failing.why) ? this.failing.times : 0;
      this.failing = { why, times: before + 1 };
      this.onChange();
      this.retry();
      throw e;
    }
  }

  /** Fills the pool again a while after a launch failed: what stood in the way may be gone (its libraries installed). */
  private retry(): void {
    if (this.drained || this.size === 0 || !this.failing) return;
    clearTimeout(this.again);
    this.again = setTimeout(() => this.refill(), retryMs(this.failing.why, this.failing.times));
    this.again.unref?.();
  }

  private async launchAny(kept?: string, extra?: string[]): Promise<B> {
    if (this.unsandboxed()) return this.launchOne(false, kept, extra);
    try {
      return await this.launchOne(true, kept, extra);
    } catch (e) {
      if (this.sandbox !== undefined) throw e;
      const browser = await this.launchOne(false, kept, extra);
      console.warn(`${new Date().toISOString()} WARN Chrome's sandbox refused on this host: browsers run with --no-sandbox {"error":${JSON.stringify((e as Error).message)}}`);
      this.noSandbox = true;
      return browser;
    }
  }

  /** A warm browser, or one launched now when none is; the pool refills behind it. */
  async take(): Promise<B> {
    let browser: B | undefined;
    while ((browser = this.ready.shift())) {
      if (browser.alive?.() ?? true) break;
      // One that died while it waited goes; try the next.
      await browser.close?.().catch(() => {});
    }
    const taken = browser ?? (await this.launch());
    this.refill();
    return taken;
  }

  /** A browser on a project's kept profile, launched now: the warm ones have fresh profiles. It holds `lease` until it
   * is gone. */
  async takeKept(lease: KeptLease): Promise<B> {
    let browser: B;
    try {
      browser = await this.launch(lease.dir);
    } catch (e) {
      lease.release();
      throw e;
    }
    browser.lease = lease;
    return browser;
  }

  /** Launches browsers in the background until the pool holds its size. */
  refill(): void {
    if (this.filling || this.ready.length >= this.size) return;
    this.filling = true;
    void (async () => {
      try {
        while (this.ready.length < this.size) {
          try {
            this.ready.push(await this.launch());
          } catch {
            // Said by `launch`, which tries again later.
            return;
          }
          if (this.drained) break;
        }
      } finally {
        this.filling = false;
        if (this.drained) await this.drain();
      }
    })();
  }

  private drained = false;

  warm(): number {
    return this.ready.length;
  }

  /** Closes every waiting browser, and any the refill is launching. */
  async drain(): Promise<void> {
    this.drained = true;
    clearTimeout(this.again);
    for (const browser of this.ready.splice(0)) await browser.close?.().catch(() => {});
  }
}

/** Where a project's kept profile lives (actions/signins.ts): `browser/kept/<project>`. */
export { keptDir };


/** Deletes what a kept profile doesn't keep, with no browser on it. */
export async function pruneKept(dir: string): Promise<void> {
  for (const name of NOT_KEPT) await rm(join(dir, "Default", name), { recursive: true, force: true });
}



/** Readies a kept profile for its next launch: made (only the node reads it) when new, its preferences set, and the
 * lock and leftovers of the browser before it cleared (the lease says none runs on it now; one killed leaves both). */
export async function readyKept(dir: string): Promise<void> {
  try {
    await mkdir(join(dir, "Default"), { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new Error(`cannot ready the bot's profile ${dir}: ${(e as Error).message}`);
  }
  for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    await rm(join(dir, lock), { force: true }).catch(() => {});
  }
  // Left by a browser that was killed (the node stopped) rather than closed.
  await pruneKept(dir);
  const prefs = join(dir, "Default", "Preferences");
  let merged: Record<string, unknown> = {};
  try {
    const read = JSON.parse(await readFile(prefs, "utf8")) as unknown;
    if (read && typeof read === "object" && !Array.isArray(read)) merged = read as Record<string, unknown>;
  } catch {}
  try {
    await writeFile(prefs, JSON.stringify(merge(merged, structuredClone(KEPT_PREFS))));
  } catch (e) {
    throw new Error(`cannot ready the bot's profile ${dir}: ${(e as Error).message}`);
  }
}


/** The projects' kept profiles from before (D221), one browser on each at a time: the session that imports it. */
export class Kept {
  /** The projects whose profile a browser runs on now. */
  private readonly held = new Set<string>();

  constructor(private readonly home: string) {}

  /** The project's profile for a browser, unless one runs on it. Throws why not. */
  take(project: string): KeptLease {
    const dir = keptDir(this.home, project);
    if (!dir) throw new Error(`${project} is no bot's id`);
    if (this.held.has(project)) throw new Error("This bot's profile from before is open in another session");
    this.held.add(project);
    let released = false;
    return {
      dir,
      release: () => {
        if (released) return;
        released = true;
        this.held.delete(project);
      },
    };
  }

  /** How many projects' profiles are held now. */
  locks(): number {
    return this.held.size;
  }
}

/** Deletes a kept profile directory, if there is one. */
export function wipeDir(dir: string): void {
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    throw new Error(`cannot delete ${dir}: ${(e as Error).message}`);
  }
}
