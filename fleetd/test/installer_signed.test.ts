// site/install.sh's own check of a release's signed files (`signed`), its list of who signs them, and the oldest
// build it installs (`at_least`), each run by `sh` from a copy of the script whose last line, `main "$@"`, is the
// test's call. The copy lists a test key's certificate where the script lists fleetd's: nothing in the environment
// names another list. No network, nothing installed.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifySigned } from "../src/update/signed.ts";
import { tempHome } from "./helpers.ts";
import { signFile, signerEnv, testKey } from "./release_signing.ts";

const home = tempHome();
afterAll(home.done);
const ROOT = resolve(import.meta.dir, "../..");
const INSTALLER = readFileSync(join(ROOT, "site/install.sh"), "utf8");
const CERTS = readFileSync(join(ROOT, "fleetd/src/update/release-certs.pem"), "utf8");
const KEY = testKey();
const OTHER = testKey();
const JSON_TEXT = `${JSON.stringify({ channel: "edge", build: "0.9.20", cliVersion: "0.9.20+20261224.1111111", sha256: { "fleetd-bun-linux-x64": "e".repeat(64) } }, null, 2)}\n`;

/** The list the script carries: the lines between `cat <<'CERTS'` and `CERTS`. */
const LIST = /(?<=\n {2}cat <<'CERTS'\n)[\s\S]*?(?=CERTS\n)/;
const MAIN = '\nmain "$@"\n';
const SH = Bun.which("sh") ?? "/bin/sh";

/** What the copy runs in place of main: one of the script's functions, saying how it ended. */
const CALL = `
ui_init
tmp="$WORK"
case "$1" in
  signed) if signed "$2" "$3" "$4"; then echo taken; else echo "refused: $why"; fi ;;
  at_least) shift; for build in "$@"; do if at_least "$build"; then echo "$build yes"; else echo "$build no"; fi; done ;;
  too_old) too_old "$2" ;;
esac
`;

let copies = 0;

/** A copy of the script that lists `certs` (the script's own when not given) and holds builds from `floor` up. */
function installer(opts: { certs?: string[]; floor?: string } = {}) {
  expect(INSTALLER.endsWith(MAIN)).toBe(true);
  let text = `${INSTALLER.slice(0, -MAIN.length)}\n${CALL}`;
  if (opts.certs) text = text.replace(LIST, opts.certs.join(""));
  if (opts.floor) text = text.replace(/^min_build=.*$/m, `min_build=${opts.floor}`);
  const dir = join(home.dir, `copy-${++copies}`);
  mkdirSync(join(dir, "work"), { recursive: true });
  writeFileSync(join(dir, "install.sh"), text);
  /** The copy's function `args` names, run by sh: its exit status, what it printed and what it said on stderr. */
  const call = (args: string[], env: Record<string, string> = {}) => {
    const ran = Bun.spawnSync([SH, join(dir, "install.sh"), ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, WORK: join(dir, "work"), ...env } });
    return { status: ran.exitCode, out: ran.stdout.toString().trim(), err: ran.stderr.toString().trim() };
  };
  /** `signed <kind>` on `bytes`: "taken" and the JSON it wrote, or why it was refused and that it wrote none. */
  const signed = (kind: "release" | "rollout", bytes: Uint8Array | undefined, name = `${kind}.signed`) => {
    const file = join(dir, name);
    const json = join(dir, "out.json");
    if (bytes) writeFileSync(file, bytes);
    writeFileSync(json, "an earlier file's JSON");
    const ran = call(["signed", kind, file, json]);
    expect([ran.status, ran.err]).toEqual([0, ""]);
    const wrote = Bun.file(json);
    return { said: ran.out, json: ran.out === "taken" ? readFileSync(json) : undefined, left: ran.out !== "taken" && wrote.size > 0 };
  };
  return { dir, call, signed };
}

test("the installer lists the certificates fleetd's programs carry, line for line", () => {
  expect(LIST.exec(INSTALLER)?.[0]).toBe(CERTS);
  expect(CERTS.endsWith("-----END CERTIFICATE-----\n")).toBe(true);
  // With its own list, nothing a test's key signed is taken.
  const real = installer();
  expect(real.signed("release", signFile("release", JSON_TEXT, KEY.key))).toEqual({ said: "refused: release.signed isn't signed by fleetd's release key", json: undefined, left: false });
});

test("signed takes a file a listed key signed and writes its JSON byte for byte; anything else is refused, with no JSON", () => {
  const sh = installer({ certs: [KEY.cert] });
  // sign.sh's own file, as a release job writes it.
  writeFileSync(join(sh.dir, "release.json"), JSON_TEXT);
  const made = Bun.spawnSync(["bash", join(ROOT, ".github/release/sign.sh"), "release", join(sh.dir, "release.json"), join(sh.dir, "made.signed")], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...signerEnv(sh.dir, KEY.key, [KEY.cert]) },
  });
  expect(made.exitCode).toBe(0);
  const file = readFileSync(join(sh.dir, "made.signed"));
  expect(sh.signed("release", file)).toEqual({ said: "taken", json: Buffer.from(JSON_TEXT), left: false });
  // The JSON's bytes as they are: no newline at its end, Windows line ends, more than ASCII.
  for (const payload of ['{"build":"0.9.20"}', '{\r\n  "build": "0.9.20"\r\n}\r\n', '{"note":"über ✓"}\n\n']) {
    expect(sh.signed("release", signFile("release", payload, KEY.key))).toEqual({ said: "taken", json: Buffer.from(payload), left: false });
  }
  // Each of these the program refuses too (src/update/signed.ts), for the same rule.
  const refused = (bytes: Uint8Array, why: string) => {
    expect(() => verifySigned("release", bytes, [KEY.cert])).toThrow();
    expect(sh.signed("release", bytes)).toEqual({ said: `refused: release.signed ${why}`, json: undefined, left: false });
  };
  const unsigned = "isn't a signed release file (its first line isn't `fleetd release v1`)";
  const notOurs = "isn't signed by fleetd's release key";
  const at = (index: number) => {
    const changed = Uint8Array.from(file);
    changed[index] = changed[index]! ^ 1;
    return changed;
  };
  refused(at(file.length - 3), notOurs); // one byte of the JSON
  refused(at(30), notOurs); // one of the signature
  refused(at(3), unsigned); // one of the first line
  refused(Buffer.from(JSON_TEXT), unsigned); // release.json itself
  refused(signFile("release", JSON_TEXT, OTHER.key), notOurs);
  refused(Buffer.concat([file, Buffer.from(" ")]), notOurs); // more after the JSON
  refused(file.subarray(0, file.length - 40), notOurs); // cut short
  refused(Buffer.from("fleetd release v1\n"), notOurs);
  refused(Buffer.from(`fleetd release v1\n\n${JSON_TEXT}`), notOurs);
  refused(Buffer.from(""), unsigned);
  // A file that isn't there, a download that never came.
  expect(sh.signed("release", undefined, "missing.signed")).toEqual({ said: `refused: missing.signed ${unsigned}`, json: undefined, left: false });
});

test("a release's signature never passes for a rollout's, nor a rollout's for a release's", () => {
  const sh = installer({ certs: [KEY.cert] });
  for (const [kind, other] of [["release", "rollout"], ["rollout", "release"]] as const) {
    const file = signFile(kind, JSON_TEXT, KEY.key);
    expect(sh.signed(kind, file).said).toBe("taken");
    expect(sh.signed(other, file, `${other}.signed`).said).toBe(`refused: ${other}.signed isn't a signed ${other} file (its first line isn't \`fleetd ${other} v1\`)`);
    // The other kind's first line over the same signature and JSON.
    const renamed = Buffer.concat([Buffer.from(`fleetd ${other} v1\n`), Buffer.from(file).subarray(`fleetd ${kind} v1\n`.length)]);
    expect(() => verifySigned(other, renamed, [KEY.cert])).toThrow();
    expect(sh.signed(other, renamed, `${other}.signed`).said).toBe(`refused: ${other}.signed isn't signed by fleetd's release key`);
  }
});

test("a second certificate in the installer's list signs too, a certificate or a public key, whatever its dates", () => {
  // The first as an X.509 certificate of one day (the real list's kind), the second as a bare public key.
  const dir = join(home.dir, "second");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "key.pem"), KEY.key, { mode: 0o600 });
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-new", "-key", join(dir, "key.pem"), "-subj", "/CN=test", "-days", "1", "-set_serial", "1", "-not_before", "20010101000000Z", "-not_after", "20010102000000Z", "-out", join(dir, "cert.pem")]);
  // An openssl from before -not_before (LibreSSL, OpenSSL 1.1): a certificate of one day, checked as it is.
  if (made.exitCode !== 0) expect(Bun.spawnSync(["openssl", "req", "-x509", "-new", "-key", join(dir, "key.pem"), "-subj", "/CN=test", "-days", "1", "-out", join(dir, "cert.pem")]).exitCode).toBe(0);
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  const one = installer({ certs: [cert] });
  const both = installer({ certs: [cert, OTHER.cert] });
  const first = signFile("release", JSON_TEXT, KEY.key);
  const second = signFile("release", JSON_TEXT, OTHER.key);
  // Before the change of key: a script that lists both takes the old key's files, as the one that lists it alone.
  expect([one.signed("release", first).said, both.signed("release", first).said]).toEqual(["taken", "taken"]);
  // After it: the new key's files, which the script from before the second certificate refuses.
  expect(both.signed("release", second)).toEqual({ said: "taken", json: Buffer.from(JSON_TEXT), left: false });
  expect(one.signed("release", second).said).toBe("refused: release.signed isn't signed by fleetd's release key");
  // Once the old one has left the list, only the new key signs.
  const after = installer({ certs: [OTHER.cert] });
  expect([after.signed("release", second).said, after.signed("release", first).said]).toEqual(["taken", "refused: release.signed isn't signed by fleetd's release key"]);
  // A list with nothing in it takes nothing.
  expect(installer({ certs: ["\n"] }).signed("release", first).said).toBe("refused: release.signed isn't signed by fleetd's release key");
});

test("without openssl the installer stops and names it, before anything is read", () => {
  const sh = installer({ certs: [KEY.cert] });
  writeFileSync(join(sh.dir, "release.signed"), signFile("release", JSON_TEXT, KEY.key));
  // Every other tool the check uses is there.
  const bin = join(sh.dir, "bin");
  mkdirSync(bin);
  for (const tool of ["head", "sed", "tail", "awk", "grep", "cp", "rm", "mkdir", "cat"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
  expect(Bun.which("openssl", { PATH: bin })).toBeNull();
  const ran = sh.call(["signed", "release", join(sh.dir, "release.signed"), join(sh.dir, "out.json")], { PATH: bin });
  expect(ran).toEqual({
    status: 1,
    out: "",
    err: "fleetd: need openssl to check fleetd's release\nInstall it with this machine's package manager (sudo apt install openssl, say), then run the installer again.",
  });
  expect(Bun.file(join(sh.dir, "out.json")).size).toBe(0);
});

test("the installer holds no build older than its own floor: three numbers compared one by one, anything else refused", () => {
  // The script's own floor is a build number.
  expect(/^min_build=(\d+\.\d+\.\d+)$/m.exec(INSTALLER)?.[1]).toBeDefined();
  const sh = installer({ floor: "0.9.805" });
  // The day-numbered builds from before 0.9 (a rollout still lists them) are older than any numbered one.
  const asked = ["0.9.805", "0.9.806", "0.9.1000", "0.10.0", "1.0.0", "2026.11.23.11", "2026.11.23.1", "0.9.805.1", "1", "1.0", "0.9.804", "0.9.99", "0.8.9000", "0.9", "0", "", "0.9.805+20261224.cd23e9c", "0.9.x", "-1.0.0", "0.9.99999999999999999999", "9".repeat(10), "1..0", ".1.0.0", "1.0.0."];
  const ran = sh.call(["at_least", ...asked]);
  expect([ran.status, ran.err]).toEqual([0, ""]);
  const yes = ran.out.split("\n").filter((line) => line.endsWith(" yes")).map((line) => line.slice(0, -4));
  expect(yes).toEqual(["0.9.805", "0.9.806", "0.9.1000", "0.10.0", "1.0.0"]);
  expect(ran.out.split("\n")).toHaveLength(asked.length);
  // What a caller stops with for a build below it: the build, the floor, and that nothing was changed.
  const stopped = sh.call(["too_old", "0.9.804"]);
  expect([stopped.status, stopped.out]).toEqual([1, ""]);
  expect(stopped.err).toBe(
    "fleetd: the release offers fleetd 0.9.804, older than this installer installs (0.9.805); nothing was changed\nRun the installer again; if it keeps failing, report it at https://github.com/unlaboredlabs/fleetd/issues.",
  );
});
