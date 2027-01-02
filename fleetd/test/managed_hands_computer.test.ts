// `fleetd managed-commands` (src/managed/hands/computer.ts): the process that holds the place on an agent's computer.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, join } from "node:path";
import { mountOf } from "../src/managed/hands/computer.ts";
import { Leaf } from "../src/managed/hands/leaf.ts";
import { State } from "../src/managed/hands/state.ts";
import { onSocket } from "../src/managed/hands/socket.ts";
import { BASE } from "../src/shared/managed/files.ts";
import { PROTOCOL } from "../src/shared/managed/wire.ts";
import { testCgroup } from "./cgroup.ts";
import { FakeKeeper, FakeRecord } from "./fake-managed.ts";
import { tempHome, waitFor } from "./helpers.ts";

const cgroup = testCgroup();
/** Whose the tests are, as the system has it: HOME may be another here. */
const [username = "", , , , , homedir = ""] = readFileSync("/etc/passwd", "utf8").split("\n").map((line) => line.split(":")).find((row) => row[2] === String(process.getuid!())) ?? [];
const done: (() => unknown)[] = [];
afterEach(async () => {
  for (const one of done.splice(0).reverse()) await one();
}, 30_000);
afterAll(() => cgroup?.done());

/** As the service's record begins a new disk. */
const begun = () => Object.assign(new FakeRecord("d1"), { line: BASE, lot: BASE, us: BASE });

let computers = 0;
function setup() {
  const home = tempHome();
  done.push(home.done);
  const dir = realpathSync(home.dir);
  const work = join(dir, "work");
  mkdirSync(work);
  // Avoid `sync -f` calling syncfs(2) on the whole shared filesystem under CI load; fsync only the named path.
  writeFileSync(join(dir, "sync"), '#!/bin/sh\n[ "$1" = "-f" ] && shift\nexec /bin/sync "$@"\n', { mode: 0o755 });
  writeFileSync(join(dir, "kept.environment"), `XDG_CONFIG_HOME=${join(dir, "config")}\n`);
  const own = join(cgroup!.dir, `computer-${++computers}`);
  const helper = new Leaf(own, "helper");
  const pids = () => readFileSync(join(helper.dir, "cgroup.procs"), "utf8").trim().split("\n").filter(Boolean);
  done.push(async () => {
    for (const leaf of [helper, ...Leaf.left(join(own, "run"))]) {
      leaf.signal("SIGKILL");
      await leaf.empty(10_000);
      leaf.remove();
    }
    new Leaf(own, "helper").remove();
    // The two that stand empty between them.
    for (const name of ["run", ""]) Bun.spawnSync(["rmdir", join(own, name)]);
  });
  const call = async (disk = "d1", ...more: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "hands-computer.ts"), own, join(dir, "kept"), "--disk", disk, "--work", work, ...more], { env: { PATH: `${dir}:${process.env.PATH}` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, err, line: JSON.parse(out) as { port: number; key: string; lost?: string; error?: string } };
  };
  const dial = async ({ port, key }: { port: number; key: string }) => {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(`${key}\n`);
    return socket;
  };
  return { dir, work, helper, pids, call, dial, state: (disk = "d1") => join(dir, "kept/disks", disk, "state/state.sqlite") };
}

describe.skipIf(!cgroup)("the process that holds the place on a computer", () => {
  test("is started once, and lives past the call and the link", async () => {
    const at = setup();
    const { code, err, line } = await at.call();
    expect([code, err]).toEqual([0, ""]);
    const pids = at.pids();
    expect(pids).toHaveLength(1);

    const record = begun();
    const keeper = new FakeKeeper(record);
    const ran = join(at.dir, "ran");
    const first = await at.dial(line);
    keeper.join(onSocket(first));
    keeper.begin("1.1", ["/bin/sh", "-c", `echo 1 >> ${ran}; until [ -e ${at.dir}/go ]; do sleep 0.02; done; echo made > out; echo said`], { cwd: at.work, env: { PATH: process.env.PATH! } });
    await waitFor(() => Bun.file(ran).size > 0, 10_000, "the command");
    first.destroy();
    writeFileSync(join(at.dir, "go"), "");

    expect(await at.call()).toEqual({ code: 0, err: "", line });
    // The disconnected helper runs sync in its own group before it signals that it can sleep.
    await waitFor(() => existsSync(join(at.dir, "kept/commands-rested")), 10_000, "the final sync");
    expect(at.pids()).toEqual(pids);
    keeper.join(onSocket(await at.dial(line)));
    await waitFor(() => !!record.ops.get("1.1")!.end, 10_000, "the end");
    expect(record.ops.get("1.1")!.end!.result).toEqual({ how: "exit", code: 0 });
    expect(record.output("1.1")).toEqual(["said\n", ""]);
    expect(record.text(join(at.work, "out"))).toBe("made\n");
    expect(readFileSync(ran, "utf8")).toBe("1\n");
  }, 60_000);

  test("begins a new disk with what is in the folder, and gets only what differs from that", async () => {
    const at = setup();
    for (const name of ["a", "b"]) writeFileSync(join(at.work, name), name);
    const { line } = await at.call();
    const record = begun();
    const keeper = new FakeKeeper(record);
    keeper.edit({ [join(at.work, "b")]: "edited" });
    keeper.join(onSocket(await at.dial(line)));
    keeper.begin("1.1", ["/bin/sh", "-c", "cat a b"], { cwd: at.work, env: { PATH: process.env.PATH! }, edits: { after: BASE, to: record.lot } });
    await waitFor(() => !!record.ops.get("1.1")!.end, 10_000, "the end");
    expect(record.output("1.1")).toEqual(["aedited", ""]);
    expect([...record.files.keys()]).toEqual([join(at.work, "b")]);
  }, 60_000);

  test("gives a command, and what that starts, the computer's own way to its programs and home", async () => {
    const at = setup();
    const { line } = await at.call();
    const record = begun();
    const keeper = new FakeKeeper(record);
    keeper.join(onSocket(await at.dial(line)));
    // By env: a shell has a way of its own to programs, which what it starts doesn't get.
    const script = "/usr/bin/env sh -c 'printenv PATH HOME USER LOGNAME SHELL LANG'";
    const run = async (op: string, env: Record<string, string>) => {
      keeper.begin(op, ["/bin/sh", "-c", script], { cwd: at.work, env });
      await waitFor(() => !!record.ops.get(op)!.end, 10_000, `the end of ${op}`);
      return record.output(op)[0]!.trim().split("\n");
    };
    expect(await run("1.1", {})).toEqual(["/usr/local/bin:/usr/bin", homedir, username, username, "/usr/bin/bash", "C.UTF-8"]);
    expect(await run("1.2", { PATH: "/usr/bin:/its/own", LANG: "C" })).toEqual(["/usr/bin:/its/own", homedir, username, username, "/usr/bin/bash", "C"]);
  }, 60_000);

  test("defaults pnpm to copies on any filesystem, even when reusing a running helper", async () => {
    const at = setup();
    const pnpm = join(at.dir, "config/pnpm");
    expect((await at.call()).code).toBe(0);
    expect(readFileSync(join(pnpm, "rc"), "utf8")).toBe("package-import-method=copy\n");
    expect(readFileSync(join(pnpm, "config.yaml"), "utf8")).toBe("packageImportMethod: copy\n");

    writeFileSync(join(pnpm, "rc"), "color=false\n");
    writeFileSync(join(pnpm, "config.yaml"), "packageImportMethod: hardlink\n");
    at.helper.signal("SIGTERM");
    expect(await at.helper.empty(10_000)).toBe(true);
    expect((await at.call()).code).toBe(0);
    expect(readFileSync(join(pnpm, "rc"), "utf8")).toBe("color=false\n");
    expect(readFileSync(join(pnpm, "config.yaml"), "utf8")).toBe("packageImportMethod: hardlink\n");

    // A caller without computer()'s pnpmCopy part (and with an extra fsType property) doesn't write defaults;
    // an updated caller reusing that running helper supplies them.
    const before = setup();
    const beforeConfig = join(before.dir, "config");
    writeFileSync(join(before.dir, "kept.no-pnpm"), "");
    const first = await before.call();
    expect(first.code).toBe(0);
    expect(existsSync(beforeConfig)).toBe(false);

    rmSync(join(before.dir, "kept.no-pnpm"));
    expect(await before.call()).toEqual(first);
    expect(readFileSync(join(beforeConfig, "pnpm/rc"), "utf8")).toBe("package-import-method=copy\n");
    expect(readFileSync(join(beforeConfig, "pnpm/config.yaml"), "utf8")).toBe("packageImportMethod: copy\n");
  }, 40_000);

  test("a command's config directory gets only missing files, never through a link, and never blocks a command", async () => {
    const at = setup();
    const pnpm = join(at.dir, "config/pnpm");
    mkdirSync(pnpm, { recursive: true });
    symlinkSync(join(at.work, "target"), join(pnpm, "rc"));
    const { line } = await at.call();
    expect(existsSync(join(at.work, "target"))).toBe(false);
    expect(existsSync(join(pnpm, "config.yaml"))).toBe(true);
    const keeper = new FakeKeeper(begun());
    keeper.join(onSocket(await at.dial(line)));
    const other = join(at.dir, "other");
    const link = join(at.dir, "link");
    const blocked = join(at.dir, "blocked");
    symlinkSync(at.work, link);
    writeFileSync(blocked, "not a folder");
    for (const [i, dir] of [other, link, at.work, "", blocked].entries()) {
      const op = `1.${i + 1}`;
      keeper.begin(op, ["/bin/true"], { cwd: at.work, env: { XDG_CONFIG_HOME: dir, HOME: at.dir } });
      await waitFor(() => !!keeper.record.ops.get(op)!.end, 10_000, "the end");
      expect(keeper.record.ops.get(op)!.end!.result).toEqual({ how: "exit", code: 0 });
    }
    expect(readFileSync(join(other, "pnpm/rc"), "utf8")).toBe("package-import-method=copy\n");
    expect(existsSync(join(at.work, "pnpm"))).toBe(false);
    expect(existsSync(join(at.dir, ".config/pnpm/config.yaml"))).toBe(true);
  }, 40_000);

  test("gives a command what the system names for everyone, as Rust's place, after what is ours", async () => {
    const at = setup();
    const rust = join(at.dir, "cargo/bin");
    mkdirSync(rust, { recursive: true });
    // `ls` is the system's too, and that one is found first.
    for (const name of ["rustdoc", "ls"]) writeFileSync(join(rust, name), "#!/bin/sh\necho rust\n", { mode: 0o755 });
    writeFileSync(join(at.dir, "kept.environment"), [
      `XDG_CONFIG_HOME=${join(at.dir, "config")}`,
      `PATH="${rust}:/usr/sbin:/usr/bin:its/own:"`, "RUSTUP_HOME=/usr/local/rustup", "HOME=/root", "LANG=C", "QUOTED='a b'",
      "# a word", "", "no line", "=none", "RAN=$(id)", "",
    ].join("\n"));
    const { line } = await at.call();
    const record = begun();
    const keeper = new FakeKeeper(record);
    keeper.join(onSocket(await at.dial(line)));
    const run = async (op: string, env: Record<string, string>) => {
      keeper.begin(op, ["/bin/sh", "-c", "/usr/bin/env sh -c 'printenv PATH RUSTUP_HOME HOME LANG QUOTED RAN; rustdoc; ls -d /'"], { cwd: at.work, env });
      await waitFor(() => !!record.ops.get(op)!.end, 10_000, `the end of ${op}`);
      return record.output(op)[0]!.trim().split("\n");
    };
    const path = `/usr/local/bin:/usr/bin:${rust}:/usr/sbin`;
    expect(await run("1.1", {})).toEqual([path, "/usr/local/rustup", homedir, "C.UTF-8", "a b", "$(id)", "rust", "/"]);
    expect(await run("1.2", { RUSTUP_HOME: "/its/own" })).toEqual([path, "/its/own", homedir, "C.UTF-8", "a b", "$(id)", "rust", "/"]);
  }, 60_000);

  test("is one, however many calls come at once", async () => {
    const at = setup();
    const calls = await Promise.all([at.call(), at.call(), at.call()]);
    expect(calls.map(({ code }) => code)).toEqual([0, 0, 0]);
    expect(new Set(calls.map(({ line }) => line.key)).size).toBe(1);
    expect(at.pids()).toHaveLength(1);
  }, 60_000);

  test("is stopped for another disk, and closes its own first", async () => {
    const at = setup();
    const { line } = await at.call();
    const pids = at.pids();
    const other = await at.call("d2");
    expect(other.code).toBe(0);
    expect(other.line.key).not.toBe(line.key);
    expect(at.pids()).toHaveLength(1);
    expect(at.pids()).not.toEqual(pids);
    const db = new Database(at.state());
    expect(db.query("SELECT closed FROM meta").get()).toEqual({ closed: 1 });
    db.close();
  }, 60_000);

  test("of another protocol ends its command, which the next one tells of, and is stopped if that takes too long", async () => {
    const at = setup();
    const said = join(at.dir, "kept/said");
    const speaksOther = () => writeFileSync(said, JSON.stringify({ ...JSON.parse(readFileSync(said, "utf8")), protocol: PROTOCOL + 1 }));
    const record = begun();
    const keeper = new FakeKeeper(record);
    const ran = join(at.dir, "ran");
    const begin = (op: string) => {
      keeper.begin(op, ["/bin/sh", "-c", `echo ${op} >> ${ran}; until [ -e ${at.dir}/go ]; do sleep 0.02; done; echo made > out; echo said`], { cwd: at.work, env: { PATH: process.env.PATH! } });
      return waitFor(() => existsSync(ran) && readFileSync(ran, "utf8").endsWith(`${op}\n`), 10_000, "the command");
    };
    const first = await at.dial((await at.call()).line);
    keeper.join(onSocket(first));
    await begin("1.1");
    first.destroy();
    speaksOther();
    const pids = at.pids();
    for (let n = 0; n < 2; n++) expect(await at.call()).toMatchObject({ code: 1, line: { error: "a command still runs under another release of fleetd" } });
    expect(at.pids()).toEqual(pids);

    writeFileSync(join(at.dir, "go"), "");
    let next = await at.call();
    for (; next.code === 1; next = await at.call()) await Bun.sleep(20);
    expect(next.code).toBe(0);
    expect(at.pids()).toHaveLength(1);
    expect(at.pids()).not.toEqual(pids);
    const second = await at.dial(next.line);
    keeper.join(onSocket(second));
    await waitFor(() => !!record.ops.get("1.1")!.end, 10_000, "the end");
    expect(record.ops.get("1.1")!.end!.result).toEqual({ how: "exit", code: 0 });
    expect(record.output("1.1")).toEqual(["said\n", ""]);
    expect(record.text(join(at.work, "out"))).toBe("made\n");
    expect(readFileSync(ran, "utf8")).toBe("1.1\n");

    rmSync(join(at.dir, "go"));
    await begin("1.2");
    second.destroy();
    speaksOther();
    expect((await at.call()).code).toBe(1);
    const long = new Date(Date.now() - 11 * 60_000);
    utimesSync(join(at.dir, "kept/other"), long, long);
    const last = await at.call();
    expect(last.code).toBe(0);
    keeper.join(onSocket(await at.dial(last.line)));
    await waitFor(() => !!record.ops.get("1.2")!.end, 10_000, "the second end");
    expect(record.ops.get("1.2")!.end!.result).toMatchObject({ how: "signal" });
    expect(readFileSync(ran, "utf8")).toBe("1.1\n1.2\n");
  }, 60_000);

  test("comes back after it was killed, and says when its disk can't", async () => {
    const at = setup();
    const { line } = await at.call();
    at.helper.signal("SIGKILL");
    await at.helper.empty(10_000);
    const again = await at.call();
    expect(again.code).toBe(0);
    expect(again.line.key).not.toBe(line.key);
    at.helper.signal("SIGKILL");
    await at.helper.empty(10_000);
    // As after a computer that went down hard, and came back.
    const db = new Database(at.state());
    db.run("UPDATE meta SET kernel = 'another'");
    db.close();
    for (let i = 0; i < 2; i++) expect(await at.call()).toMatchObject({ code: 3, line: { lost: expect.any(String) } });
    expect((await at.call("d2")).code).toBe(0);
  }, 60_000);

  test("a disk that ran commands can never start again with an empty record", async () => {
    const at = setup();
    expect((await at.call()).code).toBe(0);
    expect((await at.call("d1", "--existing")).code).toBe(0);
    at.helper.signal("SIGKILL");
    await at.helper.empty(10_000);
    rmSync(at.state());
    expect(await at.call("d1", "--existing")).toMatchObject({ code: 3, line: { lost: expect.any(String) } });
    expect(existsSync(at.state())).toBe(false);
  }, 60_000);

  test("a disk restored without the log holding its first command can't start fresh", async () => {
    const at = setup();
    const socket = await at.dial((await at.call()).line);
    const keeper = new FakeKeeper(begun());
    keeper.join(onSocket(socket));
    const ran = join(at.dir, "ran");
    keeper.begin("1.1", ["/bin/sh", "-c", `echo ran >> ${ran}; /bin/sleep 10`], { cwd: at.work });
    await waitFor(() => existsSync(ran), 10_000, "the command");
    at.helper.signal("SIGKILL");
    await at.helper.empty(10_000);
    for (const suffix of ["-wal", "-shm"]) rmSync(at.state() + suffix);
    expect(readFileSync(at.state()).length).toBeGreaterThan(0);
    expect((await at.call("d1", "--existing")).code).toBe(3);
    expect(readFileSync(ran, "utf8")).toBe("ran\n");
  }, 60_000);

  test("a background writer keeps the disk awake until its last write is saved", async () => {
    const at = setup();
    const socket = await at.dial((await at.call()).line);
    const record = begun();
    const keeper = new FakeKeeper(record);
    keeper.join(onSocket(socket));
    keeper.begin("1.1", ["/bin/sh", "-c", `(until [ -e ${at.dir}/go ]; do /bin/sleep 0.02; done; echo last > made) >/dev/null 2>&1 &`], { cwd: at.work });
    await waitFor(() => !!record.ops.get("1.1")!.end, 10_000, "the end");
    expect(record.ops.get("1.1")!.end!.left).toBe("running");
    socket.destroy();
    const marker = join(at.dir, "kept/commands-rested");
    await Bun.sleep(300);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(join(at.dir, "go"), "");
    await waitFor(() => existsSync(marker), 10_000, "the final sync");
    expect(readFileSync(join(at.work, "made"), "utf8")).toBe("last\n");
    keeper.join(onSocket(await at.dial((await at.call("d1", "--existing")).line)));
    await waitFor(() => record.text(join(at.work, "made")) === "last\n", 10_000, "the change");
  }, 60_000);

  for (const when of ["mid-sync", "sync failed", "record failed", "marked", "cancelled", "resumed"] as const) test(`a helper restart with a background writer, ${when}`, async () => {
    const at = setup();
    const marker = join(at.dir, "kept/commands-rested");
    const syncing = join(at.dir, "syncing");
    const go = join(at.dir, "go");
    writeFileSync(join(at.dir, "sync"), `#!/bin/sh
touch "${syncing}"
while [ ! -e "${go}" ]; do sleep 0.02; done
${when === "sync failed" ? "exit 1" : '[ "$1" = "-f" ] && shift\nexec /bin/sync "$@"'}
`, { mode: 0o755 });
    const { line } = await at.call();
    const socket = await at.dial(line);
    const record = begun();
    const keeper = new FakeKeeper(record);
    keeper.join(onSocket(socket));
    keeper.begin("1.1", ["/bin/sh", "-c", "/bin/sleep 120 >/dev/null 2>&1 &"], { cwd: at.work });
    await waitFor(() => !!record.ops.get("1.1")!.end, 10_000, "the end");
    expect(record.ops.get("1.1")!.end!.left).toBe("running");
    const gate = keeper.gate(true);
    await waitFor(() => keeper.gated.has(gate), 10_000, "the cutoff");
    socket.destroy();
    await waitFor(() => existsSync(syncing), 10_000, "the sync");
    const resume = async () => {
      keeper.join(onSocket(await at.dial(line)));
      keeper.begin("1.2", ["/bin/sh", "-c", `test ! -e ${marker} && echo once >> ${at.dir}/ran && /bin/sleep 120`], { cwd: at.work });
      await waitFor(() => existsSync(join(at.dir, "ran")), 10_000, "the next command after withdrawal");
    };
    if (when === "cancelled") await resume();
    if (when === "record failed") mkdirSync(`${marker}.new`);
    if (when !== "mid-sync") {
      writeFileSync(go, "");
      if (when === "marked" || when === "resumed") await waitFor(() => existsSync(marker), 10_000, "the marker");
      else await waitFor(() => at.pids().length === 1, 10_000, "sync to exit");
    }
    if (when === "resumed") await resume();
    at.helper.signal("SIGKILL");
    await at.helper.empty(10_000);
    const db = new Database(at.state());
    const closed = db.query("SELECT closed FROM meta").get();
    db.run("UPDATE meta SET kernel = 'another'");
    db.close();
    expect(existsSync(marker)).toBe(when === "marked");
    expect(closed).toEqual({ closed: when === "marked" ? 2 : 0 });
    expect((await at.call("d1", "--existing")).code).toBe(when === "marked" ? 0 : 3);
    if (when === "cancelled" || when === "resumed") expect(readFileSync(join(at.dir, "ran"), "utf8")).toBe("once\n");
  }, 60_000);

  test("takes no connection without its key", async () => {
    const at = setup();
    const { line } = await at.call();
    for (const key of ["", line.key.slice(1), `${line.key.slice(1)}0`, "x".repeat(1_000)]) {
      const socket = await at.dial({ port: line.port, key });
      let closed = false;
      socket.on("close", () => (closed = true));
      await waitFor(() => closed, 5_000, "it to be closed");
      expect(socket.bytesRead).toBe(0);
    }
  }, 60_000);
});

// The command itself, which needs root: only where the machine is thrown away after.
test.skipIf(!process.env.GITHUB_ACTIONS || process.platform !== "linux")("fleetd managed-commands runs an agent's commands as the user whose the folder is", async () => {
  // Not in /tmp: the commands have another one there.
  const home = mkdtempSync(join(homedir, "fleetd-bun-test-"));
  const work = join(realpathSync(home), "work");
  mkdirSync(work);
  const call = async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "managed-commands", "--disk", "d1", "--work", work], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    return { line: (await new Response(child.stdout).text()).trim(), code: await child.exited };
  };
  const all = "/sys/fs/cgroup/fleetd-commands";
  try {
    const { line, code } = await call();
    expect([line, code]).toEqual([expect.stringContaining('"port"'), 0]);
    expect(await call()).toEqual({ line, code: 0 });
    const { port, key } = JSON.parse(line) as { port: number; key: string };
    const socket = connect(port, "127.0.0.1");
    socket.write(`${key}\n`);
    const record = begun();
    const keeper = new FakeKeeper(record, { also: ["/tmp"] });
    keeper.join(onSocket(socket));
    keeper.edit({ [join(work, "in")]: "in" });
    const run = async (op: string, script: string, tty = false) => {
      keeper.begin(op, ["/bin/sh", "-c", script], { cwd: work, env: { PATH: process.env.PATH! }, ...(tty && { tty: { cols: 80, rows: 24 }, merge: true }) });
      await waitFor(() => !!record.ops.get(op)!.end, 20_000, `the end of ${op}`);
      return [record.ops.get(op)!.end!.result, record.output(op)[0]];
    };
    const [uid, gid] = [process.getuid!(), process.getgid!()];
    expect(await run("1.1", "id -u; id -g; stat -c '%u %g' in; cat /proc/self/cgroup; umask; echo made > out")).toEqual([
      { how: "exit", code: 0 },
      `${uid}\n${gid}\n${uid} ${gid}\n0::/fleetd-commands/run/op-1.1\n0022\n`,
    ]);
    expect(record.text(join(work, "out"))).toBe("made\n");
    expect(await run("1.4", "/usr/bin/env sh -c 'printenv HOME USER'")).toEqual([{ how: "exit", code: 0 }, `${homedir}\n${username}\n`]);
    expect(await run("1.2", "id -u; test -t 0 && echo terminal > /dev/tty", true)).toEqual([{ how: "exit", code: 0 }, `${uid}\r\nterminal\r\n`]);
    // What a computer's user can do today, a command can: here, sudo.
    expect(await run("1.3", "sudo -n id -u; sudo -n sh -c 'umask 077; mkdir roots; echo x > roots/x'")).toEqual([{ how: "exit", code: 0 }, "0\n"]);
    expect(record.text(join(work, "roots/x"))).toBe("x\n");
    // The agent's /tmp is on its disk and kept in step. The machine's own is as it was, and fleetd's things there are in both.
    const name = basename(home);
    expect(await run("1.5", `echo t > /tmp/${name}; ls -d /tmp/.fleetd-box`)).toEqual([{ how: "exit", code: 0 }, "/tmp/.fleetd-box\n"]);
    expect(record.text(`/tmp/${name}`)).toBe("t\n");
    expect(existsSync(`/tmp/${name}`)).toBe(false);
  } finally {
    Bun.spawnSync(["sudo", "-n", "sh", "-c", `for g in ${all}/run/op-* ${all}/op-helper; do echo 1 > $g/cgroup.kill; done; sleep 0.5; rmdir ${all}/run/* ${all}/op-helper ${all}/run ${all}; rm -rf "$1"`, "sh", home]);
  }
}, 90_000);

test.skipIf(!process.env.GITHUB_ACTIONS || process.platform !== "linux")("in a folder of another user, it does what that user may do", async () => {
  const child = Bun.spawn(["sudo", "-n", process.execPath, join(import.meta.dir, "hands-root.ts"), cgroup!.dir], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect([out, err, code]).toEqual(["all of it\n", "", 0]);
}, 90_000);

// Mounts take a root, which on most machines anybody can be in a namespace of its own.
const asRoot = !cgroup ? undefined : Bun.spawnSync(["unshare", "-Urm", "true"]).exitCode === 0 ? ["unshare", "-Urm"] : process.env.GITHUB_ACTIONS ? ["sudo", "-n", "unshare", "-m"] : undefined;
test.skipIf(!asRoot)("a computer that slept for long goes on as it was, also as its home is mounted anew in mid-run", async () => {
  // Not in /tmp, which is another one there.
  const dir = realpathSync(mkdtempSync(join(homedir, "fleetd-bun-test-")));
  const own = join(cgroup!.dir, `computer-${++computers}`);
  const child = Bun.spawn([...asRoot!, process.execPath, join(import.meta.dir, "hands-mounts.ts"), own, dir], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect([out, err, code]).toEqual(["all of it\n", "", 0]);
  } finally {
    Bun.spawnSync([...asRoot!, "sh", "-c", 'for g in "$1"/run/op-* "$1/op-helper"; do echo 1 > "$g/cgroup.kill"; done 2>/dev/null; sleep 0.3; rmdir "$1"/run/op-* "$1/op-helper" "$1/run" "$1" 2>/dev/null; rm -rf "$2"', "sh", own, dir]);
  }
}, 90_000);

test("its things are on the mount of the work folder", () => {
  const mounts = ["/", "/home", "/home/a\\040b", "/home/a", "/proc"].map((at, i) => `${i} 1 0:1 / ${at} rw - ext4 /dev/x rw`).join("\n");
  expect(["/srv/w", "/home/w", "/home/a b/w", "/home/ab/w"].map((folder) => mountOf(folder, mounts))).toEqual(["/", "/home", "/home/a b", "/home"]);
  expect(() => mountOf("/home/a", mounts)).toThrow("a mount of its own");
});

test("a restart before the first walk finishes still compares the files as moved", () => {
  const home = tempHome();
  done.push(home.done);
  const file = join(home.dir, "state.sqlite");
  const first = new State(file, "d1", BASE, "1:2");
  first.close(true);
  const interrupted = new State(file, "d1", BASE, "2:3");
  expect(interrupted.moved).toBe(true);
  interrupted.close();
  const retry = new State(file, "d1", BASE, "2:3");
  expect(retry.moved).toBe(true);
  retry.walked();
  retry.close();
  const next = new State(file, "d1", BASE, "2:3");
  expect(next.moved).toBe(false);
  next.close();
});
