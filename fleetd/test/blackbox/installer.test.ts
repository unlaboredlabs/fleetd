// site/install.sh, run by `sh` as `curl … | sh -s -- …` runs it, against a release directory on disk
// (FLEETD_BASE_URL=file://…) whose "fleetd" only writes down the arguments it got. No network, nothing installed
// outside a throwaway HOME. It needs no fleetd build: the join line is the CLI's own (src/cli/pair.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "../helpers.ts";
import { cleanEnv, run, script } from "./kit.ts";

setDefaultTimeout(60_000);

const INSTALLER = join(import.meta.dir, "../../../site/install.sh");

/** What the stub fleetd writes: one argument a line. */
const STUB = '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done >"$HOME/fleetd-args"\n';

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

/** A release on disk: the Bun build for each OS and arch, and their SHA256SUMS. */
function release(folder = "assets") {
  const home = tempHome();
  cleanups.push(home.done);
  const dir = home.dir;
  const assets = join(dir, folder);
  mkdirSync(assets);
  mkdirSync(join(dir, "home"));
  let sums = "";
  for (const os of ["linux", "darwin"]) {
    for (const arch of ["x64", "arm64"]) {
      const name = `fleetd-bun-${os}-${arch}`;
      writeFileSync(join(assets, name), STUB);
      sums += `${sha256(STUB)}  ${name}\n`;
    }
  }
  writeFileSync(join(assets, "SHA256SUMS"), sums);
  /** `line` run by `sh -c`, with $INSTALLER the path of site/install.sh. */
  const sh = (line: string) =>
    run(
      ["sh", "-c", line],
      cleanEnv({
        INSTALLER,
        HOME: join(dir, "home"),
        FLEETD_BASE_URL: `file://${assets}`,
        // Never this machine's own /Applications: a test that wants one makes this folder.
        FLEETD_SYSTEM_APPS: join(dir, "Applications"),
        XDG_DATA_HOME: undefined,
        // Never this machine's own startup files, units or user manager.
        XDG_CONFIG_HOME: undefined,
        XDG_RUNTIME_DIR: undefined,
        ZDOTDIR: undefined,
        DISPLAY: undefined,
        WAYLAND_DISPLAY: undefined,
      }),
    );
  const fleetdArgs = (): string[] | undefined => {
    const file = join(dir, "home/fleetd-args");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : undefined;
  };
  return { dir, assets, home: join(dir, "home"), sh, fleetdArgs };
}

test("a copied build brings this platform's database along and checks it before replacing either file", async () => {
  const r = release("Offline Build");
  const archive = `postgres-18.7-${process.platform}-${process.arch}.tar.gz`;
  const bin = join(r.home, ".fleetd/bin");
  const install = () => r.sh(`PATH="${r.dir}:$PATH" FLEETD_BASE_URL="${r.assets}" sh "$INSTALLER" --no-app --no-init`);
  script(join(r.dir, "sleep"), "");
  const build = (cli: string, database: string) => {
    writeFileSync(join(r.assets, "fleetd"), cli);
    writeFileSync(join(r.assets, archive), database);
    writeFileSync(join(r.assets, "SHA256SUMS"), `${sha256(cli)}  fleetd\n${sha256(database)}  ${archive}\n`);
  };
  build(STUB, "first");
  const ok = await install();
  expect(ok.code, ok.stderr).toBe(0);
  build(STUB + "# next", "second");
  writeFileSync(join(r.assets, archive), "damaged");
  expect((await install()).stderr).toContain(`checksum mismatch for ${archive}`);
  expect(readFileSync(join(bin, "fleetd"), "utf8")).toBe(STUB);
  expect(readFileSync(join(bin, archive), "utf8")).toBe("first");
  writeFileSync(join(r.assets, "SHA256SUMS"), `${sha256(STUB)}  fleetd\n`);
  expect((await install()).code).toBe(1);
});

// A release going up replaces its assets before its SHA256SUMS: a mismatch reads the sums again before refusing, so an
// install in that window gets the new build; a mismatch that stays is still refused, with nothing installed.
test("a release going up mid-install is read again, and a wrong sum still refused", async () => {
  for (const publishFinishes of [true, false]) {
    const r = release();
    const good = readFileSync(join(r.assets, "SHA256SUMS"), "utf8");
    writeFileSync(join(r.assets, "SHA256SUMS"), good.replaceAll(sha256(STUB), "0".repeat(64)));
    writeFileSync(join(r.assets, "SHA256SUMS.next"), good);
    // The installer's `sleep` is when the publish finishes: the right sums are up after it, or never.
    const bin = join(r.dir, "bin");
    mkdirSync(bin);
    script(join(bin, "sleep"), publishFinishes ? 'cp "$ASSETS/SHA256SUMS.next" "$ASSETS/SHA256SUMS"\n' : "");
    const out = await r.sh(`PATH=${bin}:$PATH ASSETS=${r.assets} sh "$INSTALLER" --no-init`);
    expect(out.code === 0, out.stderr).toBe(publishFinishes);
    expect(out.stderr).toContain("checking again in 10 s");
    expect(out.stderr.includes("not installing"), out.stderr).toBe(!publishFinishes);
    expect(existsSync(join(r.home, ".local/bin/fleetd"))).toBe(publishFinishes);
  }
});

// The network dropping half way through the CLI's download left a 63 MB ~/.fleetd/bin/.fleetd.new behind.
test("a download cut off half way leaves no partial file", async () => {
  const r = release();
  const bin = join(r.dir, "bin");
  mkdirSync(bin);
  // A curl that writes half the file it was asked for, then times out (curl's exit 28), as a dropped network does.
  script(
    join(bin, "curl"),
    `dest=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) dest="$2"; shift ;; -*) ;; *) url="$1" ;; esac; shift; done
case "$url" in */assets/fleetd-bun-*) ;; *) cp "\${url#file://}" "$dest"; exit ;; esac
head -c 10 "\${url#file://}" >"$dest"
exit 28
`,
  );
  const out = await r.sh(`PATH=${bin}:$PATH sh "$INSTALLER" --no-init`);
  expect(out.code, out.stderr).toBe(1);
  expect(out.stderr).toContain("this machine can't reach");
  expect(existsSync(join(r.home, ".fleetd/bin/.fleetd.new")), "the partial download is gone").toBe(false);
});

/** A machine fleetd set up: the node's unit, and a CLI whose `uninstall` removes it (as it does now), or leaves it
 * (as it did before W890). systemctl and launchctl are stand-ins that write down how they were called. */
function setUp(r: ReturnType<typeof release>, uninstallRemoves: boolean) {
  const units = join(r.home, ".config/systemd/user");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "fleetd-node.service"), "[Service]\nExecStart=fleetd node run\n");
  mkdirSync(join(r.home, ".fleetd/bin"), { recursive: true });
  script(
    join(r.home, ".fleetd/bin/fleetd"),
    `case "$1" in
  uninstall) echo "fleetd uninstall" >>"$HOME/calls"; ${uninstallRemoves ? 'rm -f "$HOME/.config/systemd/user/fleetd-node.service"' : ":"} ;;
esac
`,
  );
  const stand = join(r.dir, "stand-ins");
  mkdirSync(stand, { recursive: true });
  for (const tool of ["systemctl", "launchctl"]) script(join(stand, tool), `echo "${tool} $*" >>"$HOME/calls"\n`);
  const calls = () => (existsSync(join(r.home, "calls")) ? readFileSync(join(r.home, "calls"), "utf8") : "");
  return { path: `PATH=${stand}:$PATH`, unit: join(units, "fleetd-node.service"), calls };
}

test("without a CLI, uninstall keeps the plist if launchd never releases the service", async () => {
  const r = release();
  const agents = join(r.home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const plist = join(agents, "sh.fleetd.node.plist");
  writeFileSync(plist, "");
  const bin = join(r.dir, "bin");
  mkdirSync(bin);
  for (const tool of ["launchctl", "sleep", "systemctl"]) script(join(bin, tool), "exit 0\n");
  const out = await r.sh(`PATH=${bin}:$PATH sh "$INSTALLER" --uninstall`);
  expect(out.code, out.stderr).toBe(1);
  expect(out.stderr).toContain("sh.fleetd.node loaded after 100 seconds");
  expect(existsSync(plist)).toBe(true);
});

// A unit at the same path whose --home is outside ~/.fleetd runs another fleet (FLEETD_HOME): `fleetd uninstall` leaves
// it alone, and so does the installer, which neither stops it nor waits on it.
test("uninstall leaves another fleet's unit alone and still finishes", async () => {
  const r = release();
  const m = setUp(r, false);
  writeFileSync(m.unit, `[Service]\nExecStart=/srv/other/bin/fleetd node run --home /srv/other/node\n`);
  const out = await r.sh(`${m.path} sh "$INSTALLER" --uninstall`);
  expect(out.code, out.stderr).toBe(0);
  expect(m.calls()).not.toContain("disable --now");
  expect(existsSync(m.unit), "another fleet's unit stays").toBe(true);
  expect(existsSync(join(r.home, ".fleetd/bin"))).toBe(false);
});

const withApp = process.platform === "linux" && process.arch === "x64";
/** The release also carries the Linux app: an AppImage that has nothing to unpack. */
function app(r: ReturnType<typeof release>) {
  const name = "fleetd-desktop-linux-x86_64.AppImage";
  writeFileSync(join(r.assets, name), "#!/bin/sh\nexit 1\n");
  appendFileSync(join(r.assets, "SHA256SUMS"), `${sha256("#!/bin/sh\nexit 1\n")}  ${name}\n`);
}

// A second computer installs with --no-init and gets the app: `fleetd init`, named as the next step, made a second
// workspace there. Without the app, or on a server, it is the next step.
test.skipIf(!withApp)("after --no-init the next step is the app where it was installed, else fleetd init", async () => {
  const r = release();
  app(r);
  const second = await r.sh(`sh "$INSTALLER" --no-init --app`);
  expect(second.code, second.stderr).toBe(0);
  expect(second.stderr + second.stdout).toContain("Next, open fleetd and choose Use your own workspace");
  expect(second.stderr + second.stdout).not.toContain("fleetd init");
  const server = await r.sh(`sh "$INSTALLER" --no-init --no-app`);
  expect(server.stderr + server.stdout).toContain("fleetd init");
});

// The app was open while fleetd was uninstalled: its files went and it kept running, and the uninstaller said no
// process was left.
test.skipIf(!withApp)("uninstall closes the open app, and nothing else that was started from it", async () => {
  const r = release();
  const dir = join(r.home, "bin");
  mkdirSync(dir);
  const started: ReturnType<typeof Bun.spawn>[] = [];
  /** A program called `name` running with what an AppImage gives those it starts: a shell that waits for a line, as
   * Ubuntu's `sleep` is one program with many names and runs under no other. */
  const running = (name: string, appimage: string, ...more: string[]) => {
    if (!existsSync(join(dir, name))) copyFileSync(Bun.which("sh")!, join(dir, name));
    chmodSync(join(dir, name), 0o755);
    const proc = Bun.spawn([join(dir, name), "-c", "read line", ...more], { env: { APPIMAGE: appimage }, stdio: ["pipe", "ignore", "ignore"] });
    started.push(proc);
    return proc;
  };
  try {
    const installed = join(r.home, ".local/share/fleetd/app/fleetd-desktop.AppImage");
    const open = running("fleetd-desktop", installed);
    const terminal = running("terminal", installed);
    const other = running("fleetd-desktop", "/srv/other/fleetd-desktop.AppImage");
    const out = await r.sh(`sh "$INSTALLER" --uninstall`);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stderr + out.stdout).toContain("the fleetd app");
    expect(await Promise.race([open.exited.then(() => "closed"), Bun.sleep(2000).then(() => "open")])).toBe("closed");
    expect([terminal.exitCode, other.exitCode]).toEqual([null, null]);
  } finally {
    for (const proc of started) proc.kill("SIGKILL");
  }
});
