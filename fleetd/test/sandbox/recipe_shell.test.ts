// What the hosted template's recipe and a box's start put into a shell line, run through a real shell with stand-ins
// on PATH: each value reaches its command whole (a signed link's `&`s, `;`, `$`, backticks, spaces and quotes among
// them), nothing of it runs as a command, what can't be quoted is refused in plain words, and no URL's query reaches
// an error or a log line (W756: the cloud's template build ran its fleetd link's query as commands on 2026-11-22).
// And `deliver`, against the box's own bootstrap script, says which way fleetd reached the box.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FLEETD_PATH, fetched, hosted, parse, word } from "../../src/sandbox/providers/recipe.ts";
import { TESTED } from "../../src/node/runner/claude_pins.ts";
import { bootArgv } from "../../src/node/sandbox/remote/bootstrap.ts";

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
