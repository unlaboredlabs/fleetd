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
import { BOX_DIR, GUEST_SERVICE, bootArgv, greeting, guestLauncher, guestService, secretFile, setBoxDir, stageArgv } from "../../src/node/sandbox/remote/bootstrap.ts";
import { FRAME, GUEST_PROTOCOL, frame } from "../../src/node/sandbox/mux.ts";
import type { Duplex } from "../../src/sandbox/providers/index.ts";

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

  /** A box's disks as a test's directories: BOX_DIR (cleared by a stop), the kept fleetd's, and the secret's own the
   * image made, and a stand-in fleetd that writes what it was started with. */
  function box(o: { fleetd?: boolean } = {}) {
    const top = fresh();
    setBoxDir(join(top, "tmp", ".fleetd-box"));
    const keep = join(top, "home", "box");
    const state = join(top, "var", "fleetd-guest");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const out = join(top, "started");
    const fleetd = join(top, "image-fleetd");
    const stand = (name: string) => `#!/bin/sh\nprintf '%s\\n' ${name} "$0" "$@" "secret=$FLEETD_BOX_SECRET" > "$OUT"\n`;
    if (o.fleetd !== false) {
      writeFileSync(fleetd, stand("image"));
      chmodSync(fleetd, 0o755);
    }
    const log = join(top, "start.log");
    const made = join(top, "machine", "a b", "node");
    const script = join(top, "guest-service");
    writeFileSync(script, guestLauncher({ dirs: [made], keep, fleetd, state, log, first: "echo first ran" }));
    const boot = () => {
      const r = Bun.spawnSync(["sh", script], { env: { PATH: "/usr/bin:/bin", OUT: out }, stderr: "pipe", stdout: "pipe" });
      const started = existsSync(out) ? readFileSync(out, "utf8").trimEnd().split("\n") : undefined;
      rmSync(out, { force: true });
      return { code: r.exitCode, started };
    };
    return { top, keep, state, fleetd, log, made, boot, stand };
  }

  test("a new box takes the secret its create wrote to its own directory and starts the image's fleetd with it", () => {
    const b = box();
    mkdirSync(BOX_DIR, { recursive: true });
    writeFileSync(secretFile(), "s3cret");
    expect(b.boot()).toEqual({ code: 0, started: ["image", join(BOX_DIR, "fleetd"), "sandbox-guest", "--port", "7787", "--dir", join(BOX_DIR, "guest"), "secret=s3cret"] });
    expect(readlinkSync(join(BOX_DIR, "fleetd"))).toBe(b.fleetd);
    expect(existsSync(secretFile())).toBe(false);
    expect(readFileSync(join(b.state, "secret"), "utf8")).toBe("s3cret");
    expect(statSync(join(b.state, "secret")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(b.keep, "secret"))).toBe(false);
    expect(statSync(b.keep).mode & 0o777).toBe(0o700);
    expect(statSync(BOX_DIR).mode & 0o777).toBe(0o700);
    expect(existsSync(b.made)).toBe(true);
    const log = readFileSync(b.log, "utf8");
    expect(log).toContain("first ran");
    expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z fleetd-guest: the image starts the guest$/m);
    expect(log).toContain(`fleetd-guest: starting ${b.fleetd}`);
    expect(log).not.toContain("s3cret");
  });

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

  test("an image without fleetd keeps the secret and starts nothing until a bootstrap kept a fleetd", () => {
    const b = box({ fleetd: false });
    mkdirSync(BOX_DIR, { recursive: true });
    writeFileSync(secretFile(), "plain");
    expect(b.boot()).toEqual({ code: 0, started: undefined });
    expect(readFileSync(b.log, "utf8")).toContain("fleetd-guest: no fleetd here yet: the node starts the guest itself");
    expect(readFileSync(join(b.state, "secret"), "utf8")).toBe("plain");
    // The node's bootstrap kept its fleetd there; woken from its disk, the box starts it by itself.
    writeFileSync(join(b.keep, "fleetd"), b.stand("kept"));
    chmodSync(join(b.keep, "fleetd"), 0o755);
    rmSync(BOX_DIR, { recursive: true });
    expect(b.boot().started).toEqual(["kept", join(BOX_DIR, "fleetd"), "sandbox-guest", "--port", "7787", "--dir", join(BOX_DIR, "guest"), "secret=plain"]);
  });

  test("the image's step writes the service's script and an enabled unit that runs it as the box's user, as boat's commands run", () => {
    const top = fresh();
    const keep = "/home/fleetd/.fleetd/box";
    const dirs = ["/home/fleetd", "/home/fleetd/.fleetd/run"];
    const docker = guestService({ dirs, keep });
    const run = parse(`${BASE}${docker}`).steps.find((st) => st.args[0]!.includes(GUEST_SERVICE))!;
    // The step's machine paths, under the test's directory.
    const line = run.args[0]!
      .replaceAll("/usr/local/lib/fleetd", join(top, "lib"))
      .replaceAll("/etc/systemd/system", join(top, "systemd"))
      .replaceAll("/var/lib/fleetd-guest", join(top, "state"));
    const s = standIns();
    // The secret's directory is the box user's: chown, a stand-in here, says whom to.
    const chowned = join(top, "chowned");
    writeFileSync(join(s.bin, "chown"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(chowned)}\n`);
    chmodSync(join(s.bin, "chown"), 0o755);
    expect(bash(line, s)).toEqual({ code: 0, err: "" });
    expect(readFileSync(chowned, "utf8")).toBe(`user:user\n${join(top, "state")}\n`);
    expect(statSync(join(top, "state")).mode & 0o777).toBe(0o700);
    const script = join(top, "lib", "guest-service");
    expect(readFileSync(script, "utf8")).toBe(guestLauncher({ dirs, keep, state: join(top, "state") }).trimEnd() + "\n");
    expect(statSync(script).mode & 0o777).toBe(0o755);
    const unit = join(top, "systemd", `${GUEST_SERVICE}.service`);
    expect(readFileSync(unit, "utf8").split("\n")).toEqual([
      "[Unit]",
      "Description=fleetd's guest, from the box's own fleetd",
      "[Service]",
      "Type=simple",
      "User=user",
      "WorkingDirectory=-/home/user",
      "EnvironmentFile=-/opt/ascii-agent/.env",
      "LimitNOFILE=524288",
      `ExecStart=/bin/bash -lc 'exec ${script}'`,
      "KillMode=process",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ]);
    expect(readlinkSync(join(top, "systemd", "multi-user.target.wants", `${GUEST_SERVICE}.service`))).toBe(unit);
    // The script sh parses, and holds the image's fleetd, the kept disk and the box's paths.
    expect(Bun.spawnSync(["sh", "-n", script]).exitCode).toBe(0);
    for (const v of [FLEETD_PATH, keep, ...dirs]) expect(readFileSync(script, "utf8")).toContain(v);
    expect(guestLauncher({ dirs, keep })).toContain("state='/var/lib/fleetd-guest'");
  });

  test("a staged fleetd follows its address's redirects, as a release asset's link answers, with the box's own curl", async () => {
    const body = "#!/bin/sh\necho staged\n";
    const sha = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => (new URL(req.url).pathname === "/release" ? Response.redirect(new URL("/asset", req.url).href, 302) : new Response(body)),
    });
    try {
      const keep = join(fresh(), "keep");
      const p = Bun.spawn(stageArgv(keep, sha), { env: { PATH: "/usr/bin:/bin", FLEETD_STAGE_URL: `${server.url}release` }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect({ code, out, err }).toEqual({ code: 0, out: "", err: "" });
      expect(readFileSync(join(keep, "fleetd.next"), "utf8")).toBe(body);
    } finally {
      server.stop(true);
    }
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

  test("a guest's first message says its protocols and build; the bootstrap's says it is the bootstrap", async () => {
    const link = (...messages: (string | Uint8Array)[]): Duplex => {
      const readable = new ReadableStream<Uint8Array>({
        start(c) {
          for (const m of messages) c.enqueue(typeof m === "string" ? new TextEncoder().encode(m) : m);
          c.close();
        },
      });
      return { readable, writable: new WritableStream(), closed: new Promise(() => {}), close() {} } as unknown as Duplex;
    };
    const hello = (m: Record<string, unknown>) => frame(FRAME.DATA, 0, Buffer.from(JSON.stringify(m)));
    expect(await greeting(link(hello({ op: "hello", protocol: GUEST_PROTOCOL, hostProtocol: 3, version: "0.0.0-cloud+abc1234", host: null })))).toEqual({ kind: "guest", protocol: GUEST_PROTOCOL, hostProtocol: 3, version: "0.0.0-cloud+abc1234" });
    // A guest from before builds said theirs and their session host's protocol.
    expect(await greeting(link(hello({ op: "hello", protocol: GUEST_PROTOCOL, host: null })))).toEqual({ kind: "guest", protocol: GUEST_PROTOCOL });
    expect(await greeting(link(hello({ op: "hello", protocol: 2, version: "9.9.9", host: null })))).toEqual({ kind: "guest", protocol: 2, version: "9.9.9" });
    // Frames that aren't a hello on the control channel say only that it is the guest.
    expect(await greeting(link(frame(FRAME.DATA, 3, Buffer.from(JSON.stringify({ op: "hello", protocol: 1 })))))).toEqual({ kind: "guest" });
    expect(await greeting(link(frame(FRAME.DATA, 0, Buffer.from("{not json"))))).toEqual({ kind: "guest" });
    expect(await greeting(link(JSON.stringify({ bootstrap: 1 })))).toEqual({ kind: "bootstrap" });
    expect(await greeting(link())).toBeUndefined();
  });

  test("a woken box's start starts nothing where its image starts the guest, and the bootstrap where it doesn't", () => {
    const s = standIns();
    const top = dirname(s.bin);
    writeFileSync(join(s.bin, "bun"), `#!/bin/sh\necho bun >> "$PROBED"\n`);
    // systemd's own, and sudo as a box's user has it: the service runs while $ACTIVE is there.
    const asked = join(top, "systemctl.asked");
    const active = join(top, "active");
    writeFileSync(join(s.bin, "systemctl"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(asked)}\n[ "$1" = is-active ] && { [ -e ${JSON.stringify(active)} ]; exit; }\nexit 0\n`);
    writeFileSync(join(s.bin, "sudo"), `#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n`);
    for (const f of ["bun", "systemctl", "sudo"]) chmodSync(join(s.bin, f), 0o755);
    const keep = join(top, "keep");
    const plain = bootArgv([], keep).argv[2]!;
    expect(plain).not.toContain(GUEST_SERVICE);
    // The box's paths under the test's directory: its unit, the secret the service kept, its fleetds.
    const at = { unit: join(top, "unit"), state: join(top, "state"), image: join(top, "image-fleetd") };
    const guarded = bootArgv([], keep, { unlessService: true }).argv[2]!
      .replaceAll(`/etc/systemd/system/${GUEST_SERVICE}.service`, at.unit)
      .replaceAll("/var/lib/fleetd-guest", at.state)
      .replaceAll(FLEETD_PATH, at.image);
    expect(guarded.endsWith(plain)).toBe(true);
    const starts = () => {
      rmSync(s.probed, { force: true });
      rmSync(asked, { force: true });
      expect(Bun.spawnSync(["sh", "-c", guarded], { env: { PATH: `${s.bin}:/usr/bin:/bin`, PROBED: s.probed } }).exitCode).toBe(0);
      return existsSync(s.probed);
    };
    const systemd = () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : []);
    const exe = (p: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, "#!/bin/sh\n"), chmodSync(p, 0o755));
    // An image without the service: the bootstrap.
    expect(starts()).toBe(true);
    writeFileSync(at.unit, "");
    mkdirSync(at.state);
    exe(at.image);
    // The service, a fleetd, but no secret kept (a box made by a node that wrote none): the bootstrap.
    expect(starts()).toBe(true);
    expect(systemd()).toEqual([]);
    writeFileSync(join(at.state, "secret"), "x");
    // The service, its secret and the image's fleetd: no bootstrap, and the service started again where it ran at
    // the boot and ended (it found no fleetd before the box's home was back) ...
    expect(starts()).toBe(false);
    expect(systemd()).toEqual([`is-active -q ${GUEST_SERVICE}`, `start --no-block ${GUEST_SERVICE}`]);
    // ... and left to run where it runs.
    writeFileSync(active, "");
    expect(starts()).toBe(false);
    expect(systemd()).toEqual([`is-active -q ${GUEST_SERVICE}`]);
    // Or a fleetd a bootstrap kept, or one staged, in an image without its own.
    rmSync(at.image);
    expect(starts()).toBe(true);
    exe(join(keep, "fleetd.next"));
    expect(starts()).toBe(false);
    rmSync(join(keep, "fleetd.next"));
    exe(join(keep, "fleetd"));
    expect(starts()).toBe(false);
  });
});
