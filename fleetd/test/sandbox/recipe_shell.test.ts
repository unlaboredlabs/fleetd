// What the hosted template's recipe and a box's start put into a shell line, run through a real shell with stand-ins
// on PATH: each value reaches its command whole (a signed link's `&`s, `;`, `$`, backticks, spaces and quotes among
// them), nothing of it runs as a command, what can't be quoted is refused in plain words, and no URL's query reaches
// an error or a log line (W756: the cloud's template build ran its fleetd link's query as commands on 2026-11-22).
// And `deliver`, against the box's own bootstrap script, says which way fleetd reached the box; a box whose image starts
// the guest itself (`guestService`) starts it from its own fleetd with the secret its create wrote, and keeps both.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FLEETD_PATH, fetched, hosted, parse, word } from "../../src/sandbox/providers/recipe.ts";
import { TESTED } from "../../src/node/runner/claude_pins.ts";
import { bootArgv, guestLauncher, guestService, secretFile, stageArgv } from "../../src/node/sandbox/remote/bootstrap.ts";
import { BOX_DIR, setBoxDir } from "../../src/node/sandbox/remote/box_dir.ts";
import { prepare, type BoxFs } from "../../src/node/sandbox/remote/box_files.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-recipe-shell-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const d = join(root, `t${++made}`);
  mkdirSync(d, { recursive: true });
  return d;
};

const BASE = "FROM ubuntu:24.04\nRUN echo base\n";
const SHA = "c".repeat(64);

/** A directory of stand-ins: `curl` records its arguments (NUL-separated) and, with `CURL_WRITES`, writes that text to
 * its `-o` path; every probe name records that it ran. */
function standIns(): { bin: string; args: string; probed: string } {
  const bin = join(fresh(), "bin");
  mkdirSync(bin);
  const args = join(bin, "..", "curl.args");
  const probed = join(bin, "..", "probed");
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a" >> "$CURL_ARGS"; done
[ -n "$CURL_WRITES" ] || exit 7
while [ $# -gt 0 ]; do [ "$1" = -o ] && { printf '%s' "$CURL_WRITES" > "$2"; exit 0; }; shift; done
exit 9
`,
  );
  for (const p of ["fleetd_probe", "X-Amz-Expires=21600", "X-Amz-SignedHeaders=host"]) writeFileSync(join(bin, p), `#!/bin/sh\necho ${p} >> "$PROBED"\n`);
  for (const f of ["curl", "fleetd_probe", "X-Amz-Expires=21600", "X-Amz-SignedHeaders=host"]) chmodSync(join(bin, f), 0o755);
  return { bin, args, probed };
}

/** `line` as boat's build runs a recipe's RUN (sandbox/providers/boat.ts): `bash -c 'set -e; …'`. */
function bash(line: string, s: ReturnType<typeof standIns>, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bash", "-c", `set -e; ${line}`], { env: { PATH: `${s.bin}:/usr/bin:/bin`, CURL_ARGS: s.args, PROBED: s.probed, ...env }, stderr: "pipe", stdout: "pipe" });
  return { code: r.exitCode, err: r.stderr.toString() };
}
const curlGot = (s: ReturnType<typeof standIns>) => readFileSync(s.args, "utf8").split("\0").slice(0, -1);

describe("the recipe's shell lines", () => {

  test("a URL with `;`, `$`, backticks, quotes, `|` or `&` reaches curl byte for byte, nothing of it run", () => {
    for (const tail of [";fleetd_probe", "$(fleetd_probe)", "`fleetd_probe`", "'q'fleetd_probe", '"q"$HOME', "|fleetd_probe", "&&fleetd_probe&", "${PATH}\\"]) {
      const url = `https://releases.example.invalid/f?a=1&b=${tail}`;
      const run = parse(hosted(BASE, { claude: TESTED, fleetd: { url, sha256: SHA } })).steps.find((st) => st.args[0]!.includes(FLEETD_PATH))!;
      const s = standIns();
      const r = bash(run.args[0]!, s);
      expect({ tail, got: curlGot(s) }).toEqual({ tail, got: ["-fsSL", url, "-o", FLEETD_PATH] });
      expect(existsSync(s.probed)).toBe(false);
      expect(r.code).toBe(7);
    }
  });

  test("a path with spaces, quotes, `;`, `&`, `$` and backticks is fetched to, checked and made executable at itself", () => {
    const body = "#!/bin/sh\necho fleetd\n";
    const sha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    for (const name of ["a b", "it's", 'say "hi"', "x;fleetd_probe", "y&fleetd_probe", "$(fleetd_probe)", "`fleetd_probe`", "$HOME"]) {
      const s = standIns();
      const path = join(dirname(s.bin), name);
      const r = bash(fetched("https://releases.example.invalid/f?a=1&b=2", sha, path), s, { CURL_WRITES: body });
      expect({ name, code: r.code, err: r.err }).toEqual({ name, code: 0, err: "" });
      expect(readFileSync(path, "utf8")).toBe(body);
      expect(statSync(path).mode & 0o777).toBe(0o755);
      expect(existsSync(s.probed)).toBe(false);
    }
  });

  test("what can't be quoted safely is refused in plain words, a URL's query left out of the words", () => {
    expect(() => word("a\nb")).toThrow("the recipe can't take");
    expect(() => word("a\tb")).toThrow("control character");
    expect(() => fetched("https://h.example.invalid/x?X-Amz-Signature=madeup\n", SHA, "/p")).toThrow("the recipe can't take");
    const e = (() => {
      try {
        fetched("https://h.example.invalid/x?X-Amz-Signature=madeup\nRUN evil", SHA, "/p");
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(e).toContain("h.example.invalid");
    expect(e).not.toContain("madeup");
    for (const url of ["https://h.example.invalid/a b?X-Amz-Signature=madeup", "https://h.example.invalid/a?b=1\nRUN evil", "http://h.example.invalid/f"]) {
      expect(() => hosted(BASE, { claude: TESTED, fleetd: { url, sha256: SHA } })).toThrow("fleetd's pin needs an https URL");
      try {
        hosted(BASE, { claude: TESTED, fleetd: { url, sha256: SHA } });
      } catch (e) {
        expect((e as Error).message).not.toContain("madeup");
      }
    }
    // Claude Code's and the tunnel's steps take their URLs and paths quoted the same way.
    const d = hosted(BASE, { claude: TESTED });
    expect(d).toMatch(/curl -fsSL 'https:\/\/downloads\.claude\.ai\/[^']+' -o '\/opt\/claude\/claude-[0-9.]+'/);
    expect(d).toMatch(/curl -fsSL 'https:\/\/github\.com\/heiher\/[^']+' -o '\/usr\/local\/bin\/hev-socks5-tunnel'/);
  });

});

describe("a box's start", () => {
  test("bootArgv makes each machine path whole, whatever it holds, and runs none of it", () => {
    const s = standIns();
    writeFileSync(join(s.bin, "bun"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(s.bin, "sudo"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(s.bin, "bun"), 0o755);
    chmodSync(join(s.bin, "sudo"), 0o755);
    const top = join(dirname(s.bin), "machine");
    const dirs = ["a b", "it's", 'say "hi"', "x;fleetd_probe", "y&fleetd_probe", "$(fleetd_probe)", "`fleetd_probe`", "new\nline", "$HOME"].map((n) => join(top, n, "inner"));
    const { argv } = bootArgv(dirs);
    const r = Bun.spawnSync(argv, { env: { PATH: `${s.bin}:/usr/bin:/bin`, PROBED: s.probed }, stderr: "pipe" });
    expect({ code: r.exitCode, err: r.stderr.toString() }).toEqual({ code: 0, err: "" });
    for (const d of dirs) expect({ d, there: existsSync(d) }).toEqual({ d, there: true });
    expect(existsSync(s.probed)).toBe(false);
  });
});

describe("a box whose image starts the guest", () => {
  const before = BOX_DIR;
  afterEach(() => setBoxDir(before));

  test("the guest stays up when the kernel kills a command for memory", () => {
    const unit = guestService({ keep: "/home/user/keep" }).split("'[Service]'")[1]!.split("'[Install]'")[0]!;
    expect(unit).toContain("'OOMPolicy=continue'");
  });

  test.skipIf(process.platform !== "linux")("an older guest gets the policy once at session setup, without restarting", async () => {
    setBoxDir(fresh());
    const unit = join(BOX_DIR, "fleetd-guest.service");
    writeFileSync(unit, "[Service]\nKillMode=process\n");
    const commands: string[] = [];
    const box: BoxFs = {
      async run({ argv }) {
        const sudo = 'sudo() { shift; if [ "$1" = install ]; then "$@"; else echo "$@"; fi; }';
        const r = Bun.spawnSync(["sh", "-c", sudo + "\n" + argv[2]]);
        commands.push(...r.stdout.toString().trim().split("\n").filter(Boolean));
        return { exitCode: r.exitCode, timedOut: false, outputTail: r.stderr.toString() };
      },
      async write() { throw new Error("unexpected write"); },
      async read() { throw new Error("unexpected read"); },
    };
    await prepare(box, []);
    await prepare(box, []);
    expect(commands).toEqual(["systemctl daemon-reload"]);
    expect(readFileSync(`${unit}.d/oom.conf`, "utf8")).toBe("[Service]\nOOMPolicy=continue\n");
  });

  /** A box's disks as a test's directories: BOX_DIR (cleared by a stop), the kept fleetd's, and the secret's own the
   * image made, and a stand-in fleetd that writes what it was started with. */
  function box() {
    const top = fresh();
    setBoxDir(join(top, "tmp", ".fleetd-box"));
    const keep = join(top, "home", "box");
    const state = join(top, "var", "fleetd-guest");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const out = join(top, "started");
    const fleetd = join(top, "image-fleetd");
    const stand = (name: string) => `#!/bin/sh\nprintf '%s\\n' ${name} "$0" "$@" "secret=$FLEETD_BOX_SECRET" > "$OUT"\n`;
    writeFileSync(fleetd, stand("image"));
    chmodSync(fleetd, 0o755);
    const log = join(top, "start.log");
    const made = join(top, "machine", "a b", "node");
    const script = join(top, "guest-service");
    writeFileSync(script, guestLauncher({ dirs: [made], keep, fleetd, state, log, first: "echo first ran" }));
    const boot = () => {
      const r = Bun.spawnSync(["sh", "-c", 'sleep() { :; }; . "$1"', "sh", script], { env: { PATH: "/usr/bin:/bin", OUT: out }, stderr: "pipe", stdout: "pipe" });
      const started = existsSync(out) ? readFileSync(out, "utf8").trimEnd().split("\n") : undefined;
      rmSync(out, { force: true });
      return { code: r.exitCode, started };
    };
    return { keep, log, boot, stand };
  }

  test("a box woken from its disk starts again with its kept secret, on the build a node staged for it", () => {
    const b = box();
    mkdirSync(BOX_DIR, { recursive: true });
    writeFileSync(secretFile(), "kept-one");
    expect(b.boot().code).toBe(0);
    // A stop clears /tmp; the kept disk holds the secret, and a node staged its build since.
    rmSync(BOX_DIR, { recursive: true });
    writeFileSync(join(b.keep, "fleetd.next"), b.stand("staged"));
    chmodSync(join(b.keep, "fleetd.next"), 0o755);
    writeFileSync(join(b.keep, "fleetd.next.sha256"), "its sha");
    expect(b.boot()).toEqual({ code: 0, started: ["staged", join(BOX_DIR, "fleetd"), "sandbox-guest", "--port", "7787", "--dir", join(BOX_DIR, "guest"), "secret=kept-one"] });
    expect(existsSync(join(b.keep, "fleetd.next"))).toBe(false);
    expect(existsSync(join(b.keep, "fleetd.next.sha256"))).toBe(false);
    expect(readlinkSync(join(BOX_DIR, "fleetd"))).toBe(join(b.keep, "fleetd"));
    expect(readFileSync(b.log, "utf8")).toContain("fleetd-guest: took the staged fleetd");
    // And the next boot runs the kept build again, with nothing staged.
    rmSync(BOX_DIR, { recursive: true });
    expect(b.boot().started?.[0]).toBe("staged");
    // A new create's secret replaces the kept one.
    mkdirSync(BOX_DIR, { recursive: true });
    writeFileSync(secretFile(), "new-one");
    expect(b.boot().started?.at(-1)).toBe("secret=new-one");
  });

  test("a box with no secret at all starts nothing: its node starts the guest itself", () => {
    const b = box();
    expect(b.boot()).toEqual({ code: 0, started: undefined });
    expect(readFileSync(b.log, "utf8")).toContain("fleetd-guest: no secret: the node starts the guest itself");
    expect(lstatSync(BOX_DIR).isDirectory()).toBe(true);
    expect(existsSync(join(BOX_DIR, "fleetd"))).toBe(false);
  });

  test("a staged fleetd is fetched from its address in the environment whole, checked, and kept only when it is the one asked for", () => {
    const s = standIns();
    const keep = join(fresh(), "keep");
    const body = "#!/bin/sh\necho staged\n";
    const sha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    const url = "https://releases.example.invalid/f?a=1&b=;fleetd_probe&c=$(fleetd_probe)`fleetd_probe`";
    const stage = (sha256: string, writes: string) => {
      const r = Bun.spawnSync(stageArgv(keep, sha256), { env: { PATH: `${s.bin}:/usr/bin:/bin`, CURL_ARGS: s.args, CURL_WRITES: writes, PROBED: s.probed, FLEETD_STAGE_URL: url }, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
    };
    expect(stage(sha, body).code).toBe(0);
    expect(curlGot(s)).toContain(url);
    expect(curlGot(s)).toContain("-fsSL");
    expect(existsSync(s.probed)).toBe(false);
    expect(readFileSync(join(keep, "fleetd.next"), "utf8")).toBe(body);
    expect(statSync(join(keep, "fleetd.next")).mode & 0o777).toBe(0o755);
    expect(existsSync(join(keep, "fleetd.next.part"))).toBe(false);
    // Staged already: nothing fetched again.
    const fetches = () => curlGot(s).filter((a) => a === url).length;
    expect(stage(sha, "never read").code).toBe(0);
    expect(fetches()).toBe(1);
    expect(readFileSync(join(keep, "fleetd.next"), "utf8")).toBe(body);
    // Another build's bytes: nothing staged, nothing half-written left, and a staged one before it untouched.
    const other = new Bun.CryptoHasher("sha256").update("another release").digest("hex");
    const bad = stage(other, "something else");
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("fleetd-guest: this release's fleetd wasn't staged");
    expect(fetches()).toBe(2);
    expect(existsSync(join(keep, "fleetd.next.part"))).toBe(false);
    expect(readFileSync(join(keep, "fleetd.next"), "utf8")).toBe(body);
    // Its mark gone with the build (the service took it): fetched again.
    rmSync(join(keep, "fleetd.next"));
    expect(stage(sha, body).code).toBe(0);
    expect(fetches()).toBe(3);
    expect(stageArgv(keep, sha).join(" ")).not.toContain("example.invalid");
    expect(stageArgv(keep, sha, { after: 60 })[2]).toStartWith("sleep 60; ");
    expect(stageArgv(keep, sha)[2]).not.toContain("sleep");
    expect(() => stageArgv(keep, "'; fleetd_probe; '")).toThrow("SHA-256");
  });
});
