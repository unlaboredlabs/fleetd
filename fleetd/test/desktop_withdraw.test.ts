// A desktop page's withdrawal (rollout.yml `page-withdraw`, .github/release/renderer-withdraw.sh): edge's
// renderer-withdrawn.json gains the archive, signed so the app's own reader takes it, never loses an entry, never
// passes the app's limit, and is never pruned.
import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_WITHDRAWN } from "../../.github/release/renderer-withdraw.mts";
import { signManifest, signWithdrawn, verifyWithdrawn, type Payload } from "../../app/desktop/src/main/renderer-bundle.ts";
import { RELEASE_ASSETS } from "./release_stand_in.ts";

const ROOT = join(import.meta.dir, "../..");
const TMP = mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "fleetd-desktop-withdraw-"));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), cert: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const KEY = keys();
const OTHER = keys();
const sha = (c: string) => c.repeat(64);
const page = (sum: string, generation?: number): Payload => ({
  version: "0.9.402+20261212.abcdef0",
  contract: sha("e"),
  file: `renderer-0.9.402-${sum.slice(0, 16)}.bin`,
  sha256: sum,
  size: 10,
  files: { "index.html": sha("f") },
  ...(generation === undefined ? {} : { generation, commit: "a".repeat(40), electron: "44.11.6" }),
});
const signed = (list: { withdrawn: Array<string>; floor: number }, key = KEY.key) => `${JSON.stringify(signWithdrawn(list, key))}\n`;

let runs = 0;
/**
 * renderer-withdraw.sh for `archive` against an edge directory holding `edge` (name: text): curl answers its files
 * (404 for one it lacks, or `codes`' code), gh's upload puts the file there (or, for the name `broken`, fails), and its
 * renames change its name (`lose`: another withdrawal's list lands on this one right after). Its tool runs under Bun through a `node` on PATH, or (`node`) under Node, as the workflow runs it. Its status,
 * output and what edge holds after it.
 */
const withdraw = (
  archive: string,
  {
    edge = {},
    codes = {},
    lose = false,
    node = false,
    broken = "",
  }: { edge?: Record<string, string>; codes?: Record<string, string>; lose?: boolean; node?: boolean; broken?: string } = {},
) => {
  const dir = join(TMP, `run-${String(runs++)}`);
  const [bin, served] = [join(dir, "bin"), join(dir, "edge")];
  mkdirSync(bin, { recursive: true });
  mkdirSync(served, { recursive: true });
  for (const [name, text] of Object.entries(edge)) writeFileSync(join(served, name), text);
  for (const [name, code] of Object.entries(codes)) writeFileSync(join(dir, `code-${name}`), code);
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\nout=; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; url="$a"; done\nname="\${url##*/}"\n` +
      `if [ -f "${dir}/code-$name" ]; then printf '%s' "$(cat "${dir}/code-$name")"; exit 0; fi\n` +
      `if [ -f "${served}/$name" ]; then cp "${served}/$name" "$out"; printf 200; else printf 404; fi\n`,
    { mode: 0o755 },
  );
  const lost = signed({ withdrawn: [sha("9")], floor: 0 });
  writeFileSync(join(dir, "lost.json"), lost);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\n${RELEASE_ASSETS}\ncase "$1 $2 $3" in\n` +
      `"api -X"*) shift; release_asset_api "$@" || exit 1\n` +
      (lose ? `[ "$5" != name=renderer-withdrawn.json ] || cat "${dir}/lost.json" > "${served}/renderer-withdrawn.json"\n` : "") +
      `exit;;\n"release view edge") release_assets "${served}"; exit;;\n"release upload edge") ;;\n*) exit 1;;\nesac\n` +
      `for a in "$@"; do case "$a" in *.json) f="$a";; esac; done\n` +
      `case "$(basename "$f")" in "${broken || "none"}"|next-*-"${broken || "none"}") echo "HTTP 502: upload failed" >&2; exit 1;; esac\n` +
      `cp "$f" "${served}/$(basename "$f")"\necho "$(basename "$f")" | sed 's/^next-[^-]*-[^-]*-//' >> "${dir}/uploads"\n`,
    { mode: 0o755 },
  );
  if (!node) writeFileSync(join(bin, "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const ran = Bun.spawnSync(["bash", ".github/release/renderer-withdraw.sh", archive], {
    cwd: ROOT,
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      GITHUB_REPOSITORY: "o/r",
      UPDATES_PRIVATE_KEY_PEM: KEY.key,
      UPDATES_CERT_PEM: KEY.cert,
      ROLLOUT_DRY_RUN: "",
      TMPDIR: dir,
    },
  });
  const list = existsSync(join(served, "renderer-withdrawn.json")) ? readFileSync(join(served, "renderer-withdrawn.json"), "utf8") : null;
  return {
    status: ran.exitCode,
    out: `${ran.stdout.toString()}${ran.stderr.toString()}`,
    uploads: existsSync(join(dir, "uploads")) ? readFileSync(join(dir, "uploads"), "utf8").trim().split("\n") : [],
    /** edge's list as the app reads it: verified with the certificate the app holds. */
    list: list === null ? null : verifyWithdrawn((() => { try { return JSON.parse(list) as unknown; } catch { return null; } })(), KEY.cert),
    raw: list,
  };
};

test("withdrawing the page edge serves lists its archive and raises the floor to its generation, as the app reads it, under Node", () => {
  const a = sha("a");
  const ran = withdraw(a, { edge: { "renderer.json": JSON.stringify(signManifest(page(a, 7), KEY.key)) }, node: true });
  expect(ran.out).toContain("edge serves this page (generation 7): the floor rises to it");
  expect([ran.status, ran.list]).toEqual([0, { withdrawn: [a], floor: 7 }]);
  expect(ran.uploads).toEqual(["renderer-withdrawn.json"]);
  expect(ran.out).toContain(`withdrawn: ${a.slice(0, 16)}; edge's renderer-withdrawn.json lists it`);
  // Public logs: hashes and counts, never a key.
  expect(ran.out).not.toContain("PRIVATE KEY");
});

test("an upload that fails leaves the list as it was, and a list missing from edge is started from the copy kept before it", () => {
  const [a, b, c] = [sha("a"), sha("b"), sha("c")];
  const first = withdraw(a);
  expect([first.status, first.list]).toEqual([0, { withdrawn: [a], floor: 0 }]);
  const served = join(TMP, `run-${String(runs - 1)}`, "edge");
  const edge = { "renderer-withdrawn.json": readFileSync(join(served, "renderer-withdrawn.json"), "utf8") };
  const failed = withdraw(b, { edge, broken: "renderer-withdrawn.json" });
  expect([failed.status, failed.raw]).toEqual([1, edge["renderer-withdrawn.json"]]);
  const left = join(TMP, `run-${String(runs - 1)}`, "edge", "renderer-withdrawn-kept.json");
  expect(verifyWithdrawn(JSON.parse(readFileSync(left, "utf8")), KEY.cert)).toEqual({ withdrawn: [a], floor: 0 });
  // Run against an edge with that copy alone: a stays listed.
  const again = withdraw(b, { edge: { "renderer-withdrawn-kept.json": readFileSync(left, "utf8") } });
  expect(again.out).toContain("starting from that");
  expect([again.status, again.list]).toEqual([0, { withdrawn: [a, b], floor: 0 }]);
  // Starting from the copy, it isn't put up again: a failed upload leaves it where it was.
  expect(again.uploads).toEqual(["renderer-withdrawn.json"]);
  const keptBreaks = withdraw(b, { edge: { "renderer-withdrawn-kept.json": readFileSync(left, "utf8") }, broken: "renderer-withdrawn-kept.json" });
  expect([keptBreaks.status, keptBreaks.list]).toEqual([0, { withdrawn: [a, b], floor: 0 }]);
  const twice = withdraw(b, { edge: { "renderer-withdrawn-kept.json": readFileSync(left, "utf8") }, broken: "renderer-withdrawn.json" });
  expect(twice.status).toBe(1);
  const still = join(TMP, `run-${String(runs - 1)}`, "edge", "renderer-withdrawn-kept.json");
  expect(verifyWithdrawn(JSON.parse(readFileSync(still, "utf8")), KEY.cert)).toEqual({ withdrawn: [a], floor: 0 });
  const after = withdraw(b, { edge: { "renderer-withdrawn-kept.json": readFileSync(still, "utf8") } });
  expect([after.status, after.list]).toEqual([0, { withdrawn: [a, b], floor: 0 }]);
  // A copy edge doesn't answer for, with no list, stops as the list does; one that doesn't verify too.
  expect(withdraw(c, { codes: { "renderer-withdrawn-kept.json": "503" } })).toMatchObject({ status: 1, uploads: [] });
  expect(withdraw(c, { edge: { "renderer-withdrawn-kept.json": signed({ withdrawn: [a], floor: 0 }, OTHER.key) } })).toMatchObject({ status: 1, uploads: [] });
  // The copy fails to go up: the list is never touched.
  const keptFails = withdraw(c, { edge, broken: "renderer-withdrawn-kept.json" });
  expect([keptFails.status, keptFails.list]).toEqual([1, { withdrawn: [a], floor: 0 }]);
});

test("a list or page it can't read, or the app's limit, stops before anything is written", () => {
  const [a, b] = [sha("a"), sha("b")];
  const held = signed({ withdrawn: [a], floor: 7 });
  const stopped = (result: ReturnType<typeof withdraw>) => {
    expect(result).toMatchObject({ status: 1, uploads: [] });
  };
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": signed({ withdrawn: [a], floor: 7 }, OTHER.key) } }));
  // Edge that doesn't answer is never taken for an empty list; only a 404 is.
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": held }, codes: { "renderer-withdrawn.json": "503" } }));
  stopped(withdraw(b, { edge: { "renderer.json": JSON.stringify(signManifest(page(b, 3), OTHER.key)) } }));
  // At the app's limit.
  const full = Array.from({ length: MAX_WITHDRAWN }, (_, i) => i.toString(16).padStart(64, "0"));
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": signed({ withdrawn: full, floor: 0 }) } }));
  // Another withdrawal's list landed over this one: it fails, to run again.
  const raced = withdraw(b, { edge: { "renderer-withdrawn.json": held }, lose: true });
  expect([raced.status, raced.uploads.length, raced.out]).toEqual([1, 2, expect.stringContaining(`doesn't list ${b.slice(0, 16)} after the upload`)]);
});

test("rollout.yml withdraws a page in a job of its own, the key on main's scripts only, and no cleanup ever prunes the list", () => {
  const w = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/rollout.yml"), "utf8")) as Record<string, any>;
  expect(w.on.workflow_dispatch.inputs.action.options).toContain("page-withdraw");
  const job = w.jobs["page-withdraw"];
  // Main's scripts only, as the key's other job: a dispatch on another branch never runs its scripts with the key.
  expect(job.if).toBe("github.repository == 'unlaboredlabs/fleetd' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.action == 'page-withdraw'");
  expect((Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/desktop-renderer.yml"), "utf8")) as Record<string, any>).jobs.publish.if).toContain("github.ref == 'refs/heads/main'");
  // Every withdrawal waiting runs in turn: the default queue cancels a waiting one for the next, its archive never listed.
  expect(job.concurrency).toEqual({ group: "desktop-page-withdraw", "cancel-in-progress": false, queue: "max" });
  const steps = job.steps as Array<{ uses?: string; run?: string; env?: Record<string, string> }>;
  expect(JSON.stringify(steps)).not.toMatch(/pnpm|npm |bun /u);
  expect(steps.at(-1)?.run).toBe('.github/release/renderer-withdraw.sh "$ARCHIVE"');
  expect(steps.at(-1)?.env?.["ARCHIVE"]).toBe("${{ inputs.build }}");
  // The flag and the ticker never run for it. They hold the key too, to sign the rollout they write (sign.sh), and
  // like this job only on main's scripts: in the one step that runs rollout.ts, and nowhere else.
  for (const name of ["flag", "ticker"]) {
    const held = (w.jobs[name].steps as Array<{ run?: string; env?: Record<string, string> }>).filter((s) => JSON.stringify(s).includes("UPDATES_PRIVATE_KEY_PEM"));
    expect([name, held.length, held[0]?.run]).toEqual([name, 1, expect.stringContaining(".github/release/rollout.ts")]);
    expect(held[0]?.env?.["UPDATES_PRIVATE_KEY_PEM"]).toBe("${{ github.ref == 'refs/heads/main' && secrets.UPDATES_PRIVATE_KEY_PEM || '' }}");
  }
  expect(w.jobs.flag.if).toContain("inputs.action != 'page-withdraw'");
  expect(w.jobs.ticker.if).toContain("inputs.action != 'page-withdraw'");
  // The two cleanups of edge's assets: neither matches the list.
  const renderer = readFileSync(join(ROOT, ".github/workflows/desktop-renderer.yml"), "utf8");
  const publish = readFileSync(join(ROOT, ".github/release/publish.sh"), "utf8");
  expect(renderer).toContain("superseded '^renderer-.+\\.bin$'");
  expect(publish).toContain("superseded '^fleetd-.+-[0-9a-f]{16}(\\.zip|\\.zip\\.blockmap|\\.AppImage)?$'");
  for (const pattern of [/^renderer-.+\.bin$/u, /^fleetd-.+-[0-9a-f]{16}(\.zip|\.zip\.blockmap|\.AppImage)?$/u]) for (const name of ["renderer-withdrawn.json", "renderer-withdrawn-kept.json"]) expect(pattern.test(name)).toBe(false);
  expect([...renderer.matchAll(/delete-asset/gu)].length + [...publish.matchAll(/delete-asset/gu)].length).toBe(4);
  // The fourth takes a build's own app off the build's own release.
  expect(publish).toContain('if [[ "$name" =~ fleetd-(desktop|app)-|latest- ]]; then gh release delete-asset "$own" "$name" -y; fi');
});

// The signed list's bytes, as the app's reader sees them: unchanged by a copy.
test("the signed list is what the app's reader verifies", () => {
  const a = sha("a");
  const ran = withdraw(a);
  cpSync(join(TMP, `run-${String(runs - 1)}`, "edge", "renderer-withdrawn.json"), join(TMP, "copy.json"));
  expect(verifyWithdrawn(JSON.parse(readFileSync(join(TMP, "copy.json"), "utf8")), KEY.cert)).toEqual(ran.list);
  expect(verifyWithdrawn(JSON.parse(readFileSync(join(TMP, "copy.json"), "utf8")), OTHER.cert)).toBeNull();
});
