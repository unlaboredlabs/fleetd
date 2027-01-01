// A computer that comes back as another machine, for managed_hands_computer.test.ts, in a mount namespace of its own and as
// its root: the real command as it is on a computer, in a cgroup and a folder of the test's. /home here is the folder's, so
// the machine's own is in it by its name only.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { computer, main } from "../src/managed/hands/computer.ts";
import { Leaf } from "../src/managed/hands/leaf.ts";
import { onSocket } from "../src/managed/hands/socket.ts";
import { BASE, HOME, TMP } from "../src/shared/managed/files.ts";
import { FakeKeeper, FakeRecord } from "./fake-managed.ts";
import { waitFor } from "./helpers.ts";

const [cgroup, dir, ...argv] = process.argv.slice(2) as [string, string, ...string[]];
if (argv.length) process.exit(await main(argv, { ...computer([process.execPath, import.meta.path, cgroup, dir]), cgroup, root: false, system: join(dir, "environment") }));

const sh = (script: string, ...args: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(["/bin/sh", "-ec", script, "sh", ...args], { stdout: "ignore", stderr: "pipe" });
  if (exitCode) throw new Error(`${script}: ${stderr}`);
};
const real = join(dir, "home");
const mine = "/" + process.execPath.split("/")[1] === "/home" ? process.execPath.split("/")[2]! : "";
mkdirSync(join(real, "fleetd/src/work"), { recursive: true });
for (const name of ["a", "b", "large"]) writeFileSync(join(real, "fleetd/src/work", name), name === "large" ? "x".repeat(1 << 20) : name);
// As a computer's system has it: a mount made anywhere on it is seen everywhere.
sh('mount --make-rshared /; [ -z "$2" ] || { mkdir "$1/$2"; mount --rbind "/home/$2" "$1/$2"; }; mount --rbind "$1" /home', real, mine);

let work = join(HOME, "src/work");
let record = Object.assign(new FakeRecord("d1"), { line: BASE, lot: BASE, us: BASE });
let keeper = new FakeKeeper(record, { also: [HOME, TMP] });
const call = async () => {
  // Use the computer's /tmp even when the test runner has a private temporary directory.
  const child = Bun.spawn([process.execPath, import.meta.path, cgroup, dir, "--disk", record.disk, "--work", work], { env: { ...process.env, TMPDIR: TMP }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const line = JSON.parse(await new Response(child.stdout).text()) as { port: number; key: string };
  if (await child.exited) throw new Error(JSON.stringify(line));
  const socket = connect(line.port, "127.0.0.1");
  socket.on("error", () => {});
  socket.write(`${line.key}\n`);
  keeper.join(onSocket(socket));
  return { ...line, socket };
};
let ops = 0;
const begin = (script: string) => {
  const op = `1.${++ops}`;
  keeper.begin(op, ["/bin/sh", "-c", script], { cwd: work, env: { PATH: process.env.PATH! } });
  return op;
};
const end = async (op: string) => {
  await waitFor(() => !!record.ops.get(op)!.end, 20_000, `the end of ${op}`);
  return record.output(op).join("");
};
const run = (script: string) => end(begin(script));
const same = (what: string, is: unknown, want: unknown) => {
  if (!Bun.deepEquals(is, want)) throw new Error(`${what}: ${JSON.stringify(is)}, not ${JSON.stringify(want)}`);
};
const helper = new Leaf(cgroup, "helper");
const beside = (name: string) => join(HOME, ".fleetd-commands", name);
/** The computer sleeps for long: once it rests, its programs end, and another machine has its disk, with files that
 * `cp -a` wrote anew, as another mount. */
const sleeps = async (socket: { destroy(): void }, n: number) => {
  socket.destroy();
  await waitFor(() => existsSync(beside("commands-rested")), 10_000, "it to rest");
  helper.signal("SIGKILL");
  await helper.empty(10_000);
  const db = new Database(join(HOME, ".fleetd-commands/disks/d1/state/state.sqlite"));
  db.run("UPDATE meta SET kernel = 'another'");
  db.close();
  const inode = statSync(join(work, "a")).ino;
  if (n > 1) sh('umount -l "$1"', HOME);
  sh('cp -a "$1/fleetd" "$1/disk"; rm -r "$1/fleetd"; mv "$1/disk" "$1/fleetd"; mount --bind "$1/fleetd" "$2"', real, HOME);
  if (statSync(join(work, "a")).ino === inode) throw new Error("the files weren't written anew");
};

// The computer cloned the repository itself. The box packs refs and never had these loose files.
sh('cd "$1"; mkdir -p .git/refs/heads .git/logs/refs/heads; mkdir -p sub/.git/refs/heads; echo nested > sub/.git/refs/heads/main; echo base > ../../.bashrc; touch .git/fleetd-work-ready; echo main > .git/refs/heads/main; echo log > .git/logs/refs/heads/main', work);
let { socket } = await call();
await run("echo changed > .git/index; echo made > made; ln -s a link; rm b; echo t > /tmp/kept; echo v > /var/tmp/kept; echo h > ~/kept; echo out > /home/fleetd/src/beside");
keeper.edit({ [join(work, "a")]: "edited" });
same("a file of the keeper's", await run("cat a"), "edited");
const { own } = record;

await sleeps(socket, 1);
// The restore changed times but no contents. The box edited a working file while the computer slept.
keeper.edit({ [join(work, "a")]: "awake" });
sh('cd "$1"; touch -t 202501010000 a made large sub/.git/refs/heads/main ../../.bashrc ../../kept ../../.fleetd-commands/disks/d1/tmp/kept .git/index .git/fleetd-work-ready .git/refs/heads/main .git/logs/refs/heads/main', work);
({ socket } = await call());
await waitFor(() => !existsSync(beside("commands-rested")), 10_000, "it to be awake");
same("what it finds again", await run("cat a made link /tmp/kept /var/tmp/kept ~/kept ../beside; ls"), "awakemade\nawaket\nv\nh\nout\na\nlarge\nlink\nmade\nsub\n");
same("what it takes for a change", record.own, own);
same("the saved edit", record.text(join(work, "a")), "awake");
same("the initial home", record.text(join(HOME, ".bashrc")), undefined);
same("the computer's ref", await run("cat .git/refs/heads/main; echo new > .git/refs/heads/main"), "main\n");
same("a changed ref reaches the keeper", record.text(join(work, ".git/refs/heads/main")), "new\n");

// In mid-run the disk itself comes in place of the stand-in. What runs, and what is run later, sees what it saw.
const mount = `grep ' ${HOME} ' /proc/self/mountinfo`;
const before = await run(mount);
const long = begin(`echo at >> work-began; until [ -e go ]; do sleep 0.02; done; mv work-began ended; ${mount}`);
await waitFor(() => { try { return !!readFileSync(join(work, "work-began"), "utf8"); } catch { return false; } }, 10_000, "the long command");
sh('mount --bind "$1/fleetd" "$2"', real, HOME);
keeper.edit({ [join(work, "a")]: "again" });
writeFileSync(join(work, "go"), "");
same("the mount in mid-run", await end(long), before);
same("a file of the keeper's after it", await run("cat a"), "again");
same("a file that it moved", record.text(join(work, "ended")), "at\n");
renameSync(join(work, "go"), join(work, "gone"));
same("a file moved by its path", [await run("ls go gone 2>/dev/null"), record.text(join(work, "gone"))], ["gone\n", ""]);

// A helper that starts after that sees the disk by the other mount, and it is no other disk.
await Bun.sleep(30);
await run("true");
helper.signal("SIGKILL");
await helper.empty(10_000);
const lots = record.own;
({ socket } = await call());
same("what the next one finds", await run("cat a ended /var/tmp/kept"), "againat\nv\n");
same("what the next one takes for a change", record.own, lots);

// The last change before it sleeps leaves the file as long as it was and says it is as old: nobody could tell afterwards.
sh('cd "$1"; touch -r ended "$2/time"; printf "AT\\n" > ended; touch -r "$2/time" ended', work, dir);
await sleeps(socket, 2);
// After the last look, neither a timestamp preserved by a copy nor a target of the same length proves equality.
sh('cd "$1"; touch -r made "$2/time"; printf "MADE\\n" > made; touch -r "$2/time" made; ln -sfn b link', work, dir);
await call();
same("what it finds after one more", await run("cat a ended /tmp/kept /var/tmp/kept"), "againAT\nt\nv\n");
same("the last change before it slept", record.text(join(work, "ended")), "AT\n");
same("same size and time", record.text(join(work, "made")), "MADE\n");
// FakeRecord keeps regular files only. Check which lot the helper put the link in.
const db = new Database(join(HOME, ".fleetd-commands/disks/d1/state/state.sqlite"), { readonly: true });
same("a link of the same length", db.query("SELECT lot FROM file WHERE dir = ? AND name = 'link'").get(work), { lot: record.own });
db.close();
// A worker's home and /var/tmp aren't in the keeper's record. A container in its own PID and mount namespaces,
// outside the command's cgroup, keeps writing as the computer sleeps. Its entry point has the name Docker uses.
work = join(HOME, "work/agent");
mkdirSync(work, { recursive: true });
record = Object.assign(new FakeRecord("d2"), { line: BASE, lot: BASE, us: BASE });
keeper = new FakeKeeper(record);
({ socket } = await call());
const shim = join(dir, "containerd-shim");
symlinkSync("/bin/sh", shim);
const starting = begin("echo home > ~/mine; echo temp > /var/tmp/mine; truncate -s 400M ~/big; echo tail >> ~/big; touch ready; until [ -s stream ]; do sleep 0.02; done");
await waitFor(() => existsSync(join(work, "ready")), 10_000, "the command");
const container = Bun.spawn(["unshare", "--mount", "--pid", "--fork", "--mount-proc", "--kill-child", shim, "-c", "while :; do echo line >> stream; sleep 0.01; done"], { cwd: work, stderr: "inherit" });
try {
  await end(starting);
  same("the container", record.ops.get(starting)!.end!.left, "running");
  const gate = keeper.gate(true);
  await waitFor(() => keeper.gated.has(gate), 10_000, "the cutoff");
  socket.destroy();
  await waitFor(() => existsSync(beside("commands-rested")), 3_000, "the disk with the container to rest");
  same("what slept with it", readFileSync(beside("commands-rested"), "utf8").trim(), readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  const bytes = statSync(join(work, "stream")).size;
  await waitFor(() => statSync(join(work, "stream")).size > bytes, 2_000, "the container still writing");
  helper.signal("SIGKILL");
  await helper.empty(10_000);
} finally {
  container.kill("SIGKILL");
  await container.exited;
}
const worker = new Database(beside("disks/d2/state/state.sqlite"));
worker.run("UPDATE meta SET kernel = 'another'");
worker.close();
await call();
same("the worker's files", await run("cat ~/mine /var/tmp/mine; stat -c %s ~/big; tail -c 5 ~/big"), "home\ntemp\n419430405\ntail\n");
console.log("all of it");
process.exit(0);
