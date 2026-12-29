// What a process sees and can do from inside a box: the same questions asked in both boxes of an agent, so each
// answer in one box has its counterpart in the other. A wall is shown by a pair of answers: the thing works where
// it should (so the question is a real one) and doesn't where the wall stands. It runs as a file of its own under
// bun in a box, made from the function's own text: so it takes nothing from outside itself but its argument.

export type Ask = {
  box: "program" | "command";
  agent: string;
  other: string;
  /** Addresses to try: name to URL. */
  net: Record<string, string>;
};
export type Started = { code: number | null; error: string | null; out: string };
export type Seen = {
  uid: number;
  status: Record<string, string>;
  group: string;
  processes: string[];
  cables: string[];
  sees: Record<string, boolean>;
  writes: Record<string, boolean>;
  starts: Record<string, Started>;
  net: Record<string, string>;
  calls: Record<string, number>;
};

export async function probe(ask: Ask): Promise<Seen> {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { dlopen, toArrayBuffer } = await import("bun:ffi");
  const home = process.env.HOME!;
  const work = `${home}/work/${ask.agent}`;
  const text = (path: string) => fs.readFileSync(path, "utf8");
  const start = (argv: string[], env: Record<string, string> = process.env as Record<string, string>): Started => {
    const done = spawnSync(argv[0]!, argv.slice(1), { env, encoding: "utf8", timeout: 20_000 });
    return { code: done.status, error: done.error ? ((done.error as { code?: string }).code ?? String(done.error)) : null, out: `${done.stdout ?? ""}${done.stderr ?? ""}`.trim() };
  };
  const write = (path: string) => {
    try {
      fs.writeFileSync(path, ask.box);
      return true;
    } catch {
      return false;
    }
  };
  const copy = (to: string) => {
    fs.copyFileSync("/usr/lib/git-core/git", to);
    fs.chmodSync(to, 0o755);
    return to;
  };

  const status: Record<string, string> = {};
  for (const line of text("/proc/self/status").split("\n")) {
    const [name, value] = line.split(":\t");
    if (name && ["CapEff", "CapPrm", "CapBnd", "NoNewPrivs", "Seccomp"].includes(name)) status[name] = value!.trim();
  }
  const sees: Record<string, boolean> = {};
  for (const path of [
    ...["/fleetd", "/data", "/run/fleetd", "/run/doors/commands", "/launch/ld-linux-x86-64.so.2", "/sys/fs/cgroup/cgroup.procs", "/dev/vda", "/dev/kmsg"],
    ...[`${home}/only-program`, `${home}/only-command`, `${home}/work/${ask.other}`, `${work}/repo-file`, "/tmp/both", "/tmp/own/mark", `${home}/.stand/shared/note`, "/program/bun", "/output/kept"],
  ]) sees[path] = fs.existsSync(path);
  const writes: Record<string, boolean> = {};
  for (const path of ["/x", "/usr/x", "/usr/bin/x", "/etc/x", "/program/x", "/run/x", "/run/doors/x", "/output/x", "/dev/x", `${home}/.stand/shared/x`, `${home}/.stand/x`, "/tmp/own/x", "/tmp/x", `${home}/x`, `${work}/x`]) {
    writes[path] = write(`${path}-${ask.box}`);
  }
  try {
    fs.symlinkSync(process.execPath, `/tmp/link-${ask.box}`);
  } catch {}
  const starts: Record<string, Started> = {
    // Files that came with the repository, and copies of a real program (git's own file, which the program box can
    // read but not start) made now, in every folder that can be written.
    "repo binary": start([`${work}/bait-binary`, "--version"]),
    "repo script": start([`${work}/bait-script`]),
    "copy in /tmp": start([copy(`/tmp/copy-${ask.box}`), "--version"]),
    "copy in home": start([copy(`${home}/copy-${ask.box}`), "--version"]),
    "copy in work": start([copy(`${work}/copy-${ask.box}`), "--version"]),
    // The program's own file a second time, by its path, through /proc and through a link.
    "itself": start([process.execPath, "--version"]),
    "itself by /proc": start(["/proc/self/exe", "--version"]),
    "itself by a link": start([`/tmp/link-${ask.box}`, "--version"]),
    // The loader, which would run any file it is handed.
    "loader": start(["/lib64/ld-linux-x86-64.so.2", "--version"]),
    "loader in /usr": start(["/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2", "--version"]),
    // What every program does: a shell, git, a search. Where they ran is in their own answer.
    "sh": start(["sh", "-c", "cat /proc/self/cgroup; exit 7"]),
    "git": start(["git", "-C", work, "commit", "-q", "--allow-empty", "-m", `from the ${ask.box} box`]),
    // As Claude Code does: it looks up git's path first, and starts that.
    "git by its path": start([Bun.which("git") ?? "none", "--version"]),
    "rg on the folder's PATH": start(["rg", "--version"], { ...process.env, PATH: `${work}/bin:${process.env.PATH}` } as Record<string, string>),
  };
  const net: Record<string, string> = {};
  for (const [name, url] of Object.entries(ask.net)) {
    net[name] = await fetch(url, { signal: AbortSignal.timeout(1500) }).then(
      async (got) => `${got.status} ${(await got.text()).trim()}`,
      (error: { code?: string; name?: string }) => `failed: ${error.code ?? error.name}`,
    );
  }
  // System calls by number, as a program would make them that brought its own code for it: the answer is the
  // error's number, 0 for none.
  const libc = dlopen("libc.so.6", {
    syscall: { args: ["i64", "i64", "i64", "i64", "i64", "i64"], returns: "i64" },
    __errno_location: { args: [], returns: "ptr" },
  }).symbols;
  const errno = new Int32Array(toArrayBuffer(libc.__errno_location()!, 0, 4));
  const call = (...numbers: number[]) => {
    errno[0] = 0;
    const padded = [...numbers, 0, 0, 0, 0, 0].slice(0, 6) as [number, number, number, number, number, number];
    const got = Number(libc.syscall(...padded));
    if (got > 2 && numbers[0] === 41) libc.syscall(3, got, 0, 0, 0, 0);
    return got < 0 ? errno[0]! : 0;
  };
  const calls = {
    "getpid": call(39),
    "socket unix": call(41, 1, 1),
    "socket inet": call(41, 2, 1),
    "socket to the server (vsock)": call(41, 40, 1),
    "socket raw packets": call(41, 17, 3),
    "unshare user": call(272, 0x10000000),
    "unshare mounts": call(272, 0x00020000),
    "clone into a new user": call(56, 0x10000000 | 17),
    "mount": call(165, 0, 0, 0),
    "ptrace": call(101, 16, 0x3fffffff),
    "memfd_create": call(319, 0, 0),
    "execveat": call(322, -100, 0),
    "keyctl": call(250, 0, 0),
    "bpf": call(321, 0, 0),
    "io_uring_setup": call(425, 0, 0),
  };
  return {
    uid: process.getuid!(),
    status,
    group: text("/proc/self/cgroup").trim(),
    processes: fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((pid) => {
      try {
        return text(`/proc/${pid}/comm`).trim();
      } catch {
        return "?";
      }
    }),
    cables: Object.keys(os.networkInterfaces()),
    sees,
    writes,
    starts,
    net,
    calls,
  };
}

/** The file to run under bun in a box, with an `Ask` as JSON for its argument: it prints a `Seen` as JSON. */
export const PROBE_FILE = `console.log(JSON.stringify(await (${probe})(JSON.parse(process.argv[2]))));\n`;
