// site/install.sh, run by `sh` as `curl … | sh -s -- …` runs it, against a release directory on disk
// (FLEETD_BASE_URL=file://…) whose "fleetd" only writes down the arguments it got. No network, nothing installed
// outside a throwaway HOME. It needs no fleetd build: the join line is the CLI's own (src/cli/pair.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "../helpers.ts";
import { cleanEnv, run, script } from "./kit.ts";

setDefaultTimeout(60_000);

const INSTALLER = join(import.meta.dir, "../../../site/install.sh");

/** What the stub fleetd writes: one argument a line. */
const STUB = '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done >"$HOME/fleetd-args"\n';
/** A build that takes a join's code in FLEETD_JOIN_CODE, as its help says: it writes its arguments, then the code it got. */
const STUB_ENV =
  '#!/bin/sh\nif [ "$1" = help ]; then echo "its one-time code comes in FLEETD_JOIN_CODE"; exit 0; fi\n' +
  'for a in "$@"; do printf \'%s\\n\' "$a"; done >"$HOME/fleetd-args"\nprintf \'env:%s\\n\' "${FLEETD_JOIN_CODE:-}" >>"$HOME/fleetd-args"\n';

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanups.splice(0)) done();
});

/** A release on disk: the Bun build for each OS and arch, and their SHA256SUMS. */
function release(stub = STUB) {
  const home = tempHome();
  cleanups.push(home.done);
  const dir = home.dir;
  const assets = join(dir, "assets");
  mkdirSync(assets);
  mkdirSync(join(dir, "home"));
  let sums = "";
  for (const os of ["linux", "darwin"]) {
    for (const arch of ["x64", "arm64"]) {
      const name = `fleetd-bun-${os}-${arch}`;
      writeFileSync(join(assets, name), stub);
      sums += `${sha256(stub)}  ${name}\n`;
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
