// Git as the copies' own hand: it fetches and lays out a repository nobody here has looked at, so it runs without
// rights, sees no config but the copy's own, which holds nothing of the repository, and starts nothing the repository
// names: no hooks, no filters (a file of Git LFS stays its pointer), no submodules.
//
// An agent's sign-in reaches git in its environment alone, for the one fetch it is given for. The helper that hands it
// on is bound to the host's own address, as everywhere in fleetd (src/shared/git_login.ts).

/** How an agent signs in to a repo's host: the pairs of git's config that name its helper, and the variables this reads. */
export type SignIn = { config: [key: string, value: string][]; env: Record<string, string> };

export type Ran = { code: number; out: string; err: string };
/** What is put before a program's words so that it runs as the files' owner and without rights. The sign-in is in the
 * environment it is started with, never in its words. */
export type Guard = (argv: string[], cwd: string) => string[];

export const plain = (owner: { uid: number; gid: number }): Guard => (argv) =>
  ["setpriv", `--reuid=${owner.uid}`, `--regid=${owner.gid}`, "--clear-groups", "--inh-caps=-all", "--bounding-set=-all", "--no-new-privs", ...argv];

/** Runs it to its end; `signal` ends it and all it started. */
async function run(argv: string[], cwd: string, env: Record<string, string>, { signal, input }: { signal?: AbortSignal; input?: string }): Promise<Ran> {
  // Its own process group, so that what git starts (its transport, the indexer) ends with it.
  const child = Bun.spawn(argv, { cwd, env, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe", detached: true });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  };
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out, err };
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

const CONFIG: [string, string][] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["protocol.allow", "never"],
  ["protocol.https.allow", "always"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["advice.detachedHead", "false"],
  // A host that stops sending is given up on, so nobody waits behind it for ever.
  ["http.lowSpeedLimit", "1000"],
  ["http.lowSpeedTime", "30"],
  // The machine is small, whatever the repository: a large file is streamed, never held, and two threads index.
  ["core.bigFileThreshold", "16m"],
  ["core.deltaBaseCacheLimit", "32m"],
  ["pack.threads", "2"],
  ["checkout.workers", "2"],
];

export class Git {
  constructor(private readonly guard: Guard, private readonly more: [string, string][] = []) {}

  /** `git args` in `cwd`. Its words are in English and hold no value of the sign-in. */
  async say(cwd: string, args: string[], o: { signIn?: SignIn; signal?: AbortSignal; input?: string; maxFile?: number } = {}): Promise<Ran> {
    if (o.signIn?.config.some(([key]) => !key.startsWith("credential."))) throw new Error("a sign-in may only name git's credential helper");
    const pairs = [...CONFIG, ...this.more, ...(o.signIn?.config ?? [])];
    const env: Record<string, string> = {
      ...o.signIn?.env,
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: "/nonexistent",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(pairs.length),
    };
    pairs.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    const argv = this.guard(["git", ...args], cwd);
    // Even a single pack can fill the disk between two looks at the room.
    if (o.maxFile !== undefined) argv.unshift("prlimit", `--fsize=${o.maxFile}`, "--");
    const ran = await run(argv, cwd, env, o);
    for (const secret of Object.values(o.signIn?.env ?? {})) if (secret) ran.err = ran.err.replaceAll(secret, "***");
    return ran;
  }

  /** The same, for a command that has no reason to fail. */
  async must(cwd: string, args: string[], o: { signal?: AbortSignal; input?: string } = {}): Promise<string> {
    const ran = await this.say(cwd, args, o);
    o.signal?.throwIfAborted();
    if (ran.code !== 0) throw new Error(`git ${args[0]} failed: ${lastLine(ran.err)}`);
    return ran.out;
  }
}

export const lastLine = (s: string): string => s.trim().split("\n").at(-1) ?? "";

/** Whether git's words say that the host knows the repository not, or not for this sign-in. */
export const refusedByHost = (err: string): boolean =>
  /Authentication failed|could not read (Username|Password)|terminal prompts disabled|Invalid username or token|Repository not found|repository '.*' not found|does not appear to be a git repository|returned error: (401|403|404)/i.test(err);

/** Whether they say that it has the repository, and not the commit asked for by its name. */
export const unknownToHost = (err: string): boolean => /not our ref|unadvertised object/i.test(err);
