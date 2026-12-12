// A desktop page's withdrawal (rollout.yml `page-withdraw`, .github/release/renderer-withdraw.sh): edge's
// renderer-withdrawn.json gains the archive, signed so the app's own reader takes it, never loses an entry, never
// passes the app's limit, and is never pruned.
import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_WITHDRAWN, merged } from "../../.github/release/renderer-withdraw.mts";
import { parseWithdrawn, signManifest, signWithdrawn, verifyWithdrawn, type Payload } from "../../app/desktop/src/main/renderer-bundle.ts";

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
 * (404 for one it lacks, or `codes`' code), gh's upload puts the file there (or, `lose`, another withdrawal's list in its
 * place; or, for the name `broken`, deletes edge's copy and fails, as --clobber does when the upload fails). Its tool runs under Bun through a `node` on PATH, or (`node`) under Node, as the workflow runs it. Its status,
 * output and what edge holds after it.
 */
const withdraw = (
  archive: string,
  {
    edge = {},
    codes = {},
    lose = false,
    dry = false,
    node = false,
    broken = "",
  }: { edge?: Record<string, string>; codes?: Record<string, string>; lose?: boolean; dry?: boolean; node?: boolean; broken?: string } = {},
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
    `#!/bin/sh\n[ "$1 $2 $3" = "release upload edge" ] || exit 1\nfor a in "$@"; do case "$a" in *.json) f="$a";; esac; done\n` +
      `if [ "$(basename "$f")" = "${broken}" ]; then rm -f "${served}/${broken}"; echo "HTTP 502: upload failed" >&2; exit 1; fi\n` +
      (lose ? `cp "${dir}/lost.json" "${served}/$(basename "$f")"\n` : `cp "$f" "${served}/$(basename "$f")"\n`) +
      `echo "$*" >> "${dir}/uploads"\n`,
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
      ROLLOUT_DRY_RUN: dry ? "1" : "",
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

test("the list grows by archive, never loses one, and stops before the app's limit", () => {
  const a = sha("a");
  expect(merged(null, a, 0)).toEqual({ withdrawn: [a], floor: 0 });
  expect(merged({ withdrawn: [sha("b")], floor: 9 }, a, 4)).toEqual({ withdrawn: [sha("b"), a], floor: 9 });
  expect(merged({ withdrawn: [a], floor: 3 }, a, 7)).toEqual({ withdrawn: [a], floor: 7 });
  // The archive's SHA-256, never its file name or a manifest's.
  for (const bad of ["renderer-0.9.402-aaaaaaaaaaaaaaaa.bin", sha("A"), sha("a").slice(1), ""]) expect(() => merged(null, bad, 0)).toThrow("isn't an archive's SHA-256");
  // At the app's limit the next one fails loudly: a longer list the app ignores whole.
  const full = Array.from({ length: MAX_WITHDRAWN }, (_, i) => i.toString(16).padStart(64, "0"));
  expect(MAX_WITHDRAWN).toBe(1024);
  expect(parseWithdrawn(JSON.stringify({ withdrawn: [...full, a], floor: 0 }))).toBeNull();
  expect(() => merged({ withdrawn: full, floor: 0 }, a, 0)).toThrow("one more and apps ignore every withdrawal on it");
  expect(merged({ withdrawn: full, floor: 0 }, full[5] ?? "", 2)).toEqual({ withdrawn: full, floor: 2 });
});

test("withdrawing the page edge serves lists its archive and raises the floor to its generation, as the app reads it, under Node", () => {
  const a = sha("a");
  const ran = withdraw(a, { edge: { "renderer.json": JSON.stringify(signManifest(page(a, 7), KEY.key)) }, node: true });
  expect(ran.out).toContain("edge serves this page (generation 7): the floor rises to it");
  expect([ran.status, ran.list]).toEqual([0, { withdrawn: [a], floor: 7 }]);
  expect(ran.uploads).toEqual([expect.stringMatching(/^release upload edge -R o\/r .*\/renderer-withdrawn\.json --clobber$/u)]);
  expect(ran.out).toContain(`withdrawn: ${a.slice(0, 16)}; edge's renderer-withdrawn.json lists it`);
  // Public logs: hashes and counts, never a key.
  expect(ran.out).not.toContain("PRIVATE KEY");
});

test("a later withdrawal keeps every archive and the floor; another page's withdrawal leaves the floor", () => {
  const [a, b, c] = [sha("a"), sha("b"), sha("c")];
  const edge = { "renderer.json": JSON.stringify(signManifest(page(c, 9), KEY.key)), "renderer-withdrawn.json": signed({ withdrawn: [a], floor: 7 }) };
  const ran = withdraw(b, { edge });
  expect(ran.out).toContain("edge serves another page (cccccccccccccccc, generation 9): the floor stays");
  expect([ran.status, ran.list]).toEqual([0, { withdrawn: [a, b], floor: 7 }]);
  // Again: nothing doubled. An unsequenced page served, or none: the floor stays.
  expect(withdraw(a, { edge }).list).toEqual({ withdrawn: [a], floor: 7 });
  expect(withdraw(c, { edge: { "renderer.json": JSON.stringify(signManifest(page(c), KEY.key)) } }).list).toEqual({ withdrawn: [c], floor: 0 });
  expect(withdraw(c).list).toEqual({ withdrawn: [c], floor: 0 });
  // A dry run says what it would write and writes nothing.
  const dry = withdraw(b, { edge, dry: true });
  expect([dry.status, dry.uploads, dry.out]).toEqual([0, [], expect.stringContaining("dry run: would sign and upload renderer-withdrawn.json with 2 archives, floor 7")]);
});

test("an upload that fails after deleting the list loses no withdrawal: the next run starts from the copy kept before it", () => {
  const [a, b, c] = [sha("a"), sha("b"), sha("c")];
  const first = withdraw(a);
  expect([first.status, first.list]).toEqual([0, { withdrawn: [a], floor: 0 }]);
  const served = join(TMP, `run-${String(runs - 1)}`, "edge");
  const edge = { "renderer-withdrawn.json": readFileSync(join(served, "renderer-withdrawn.json"), "utf8") };
  // The replacement fails once --clobber deleted the list: edge holds none, and the copy with a.
  const failed = withdraw(b, { edge, broken: "renderer-withdrawn.json" });
  expect([failed.status, failed.raw]).toEqual([1, null]);
  const left = join(TMP, `run-${String(runs - 1)}`, "edge", "renderer-withdrawn-kept.json");
  expect(verifyWithdrawn(JSON.parse(readFileSync(left, "utf8")), KEY.cert)).toEqual({ withdrawn: [a], floor: 0 });
  // Run again against what edge holds then: a stays listed.
  const again = withdraw(b, { edge: { "renderer-withdrawn-kept.json": readFileSync(left, "utf8") } });
  expect(again.out).toContain("starting from that");
  expect([again.status, again.list]).toEqual([0, { withdrawn: [a, b], floor: 0 }]);
  // Starting from the copy, it's never put up again over itself: a second failed upload leaves it where it was.
  expect(again.uploads).toEqual([expect.stringMatching(/\/renderer-withdrawn\.json --clobber$/u)]);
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
  const stopped = (r: ReturnType<typeof withdraw>, why: string) => {
    expect([r.status, r.uploads, r.out]).toEqual([1, [], expect.stringContaining(why)]);
  };
  // Signed with another key, or not a list: replacing it would bring back what it holds.
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": signed({ withdrawn: [a], floor: 7 }, OTHER.key) } }), "doesn't verify with UPDATES_CERT_PEM: not replacing it");
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": "<html>rate limited</html>" } }), "isn't JSON");
  // Edge that doesn't answer is never taken for an empty list; only a 404 is.
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": held }, codes: { "renderer-withdrawn.json": "503" } }), "couldn't read edge's renderer-withdrawn.json (HTTP 503)");
  stopped(withdraw(b, { codes: { "renderer.json": "000" } }), "couldn't read edge's renderer.json (HTTP 000)");
  stopped(withdraw(b, { edge: { "renderer.json": JSON.stringify(signManifest(page(b, 3), OTHER.key)) } }), "edge's renderer.json doesn't verify");
  // Not an archive's SHA-256.
  stopped(withdraw("renderer-0.9.402-bbbbbbbbbbbbbbbb.bin"), "isn't a page archive's SHA-256");
  // At the app's limit.
  const full = Array.from({ length: MAX_WITHDRAWN }, (_, i) => i.toString(16).padStart(64, "0"));
  stopped(withdraw(b, { edge: { "renderer-withdrawn.json": signed({ withdrawn: full, floor: 0 }) } }), "one more and apps ignore every withdrawal on it");
  // Another withdrawal's list landed over this one: it fails, to run again.
  const raced = withdraw(b, { edge: { "renderer-withdrawn.json": held }, lose: true });
  expect([raced.status, raced.uploads.length, raced.out]).toEqual([1, 2, expect.stringContaining(`doesn't list ${b.slice(0, 16)} after the upload`)]);
});

test("rollout.yml withdraws a page in a job of its own, the key beside nothing else, and no cleanup ever prunes the list", () => {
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
  // The key is this job's alone; the flag and the ticker hold the cloud's credentials and never run for it.
  for (const [name, other] of Object.entries(w.jobs as Record<string, any>)) {
    if (name !== "page-withdraw") expect([name, JSON.stringify(other)]).toEqual([name, expect.not.stringContaining("UPDATES_PRIVATE_KEY_PEM")]);
  }
  expect(w.jobs.flag.if).toContain("inputs.action != 'page-withdraw'");
  expect(w.jobs.ticker.if).toContain("inputs.action != 'page-withdraw'");
  // The two cleanups of edge's assets: neither matches the list.
  const renderer = readFileSync(join(ROOT, ".github/workflows/desktop-renderer.yml"), "utf8");
  const publish = readFileSync(join(ROOT, ".github/release/publish.sh"), "utf8");
  expect(renderer).toContain('"$name" =~ ^renderer-.+\\.bin$');
  expect(publish).toContain('"$name" =~ ^fleetd-.+-[0-9a-f]{16}(\\.zip|\\.zip\\.blockmap|\\.AppImage)?$');
  for (const pattern of [/^renderer-.+\.bin$/u, /^fleetd-.+-[0-9a-f]{16}(\.zip|\.zip\.blockmap|\.AppImage)?$/u]) for (const name of ["renderer-withdrawn.json", "renderer-withdrawn-kept.json"]) expect(pattern.test(name)).toBe(false);
  expect([...renderer.matchAll(/delete-asset/gu)].length + [...publish.matchAll(/delete-asset/gu)].length).toBe(3);
});

// The signed list's bytes, as the app's reader sees them: unchanged by a copy.
test("the signed list is what the app's reader verifies", () => {
  const a = sha("a");
  const ran = withdraw(a);
  cpSync(join(TMP, `run-${String(runs - 1)}`, "edge", "renderer-withdrawn.json"), join(TMP, "copy.json"));
  expect(verifyWithdrawn(JSON.parse(readFileSync(join(TMP, "copy.json"), "utf8")), KEY.cert)).toEqual(ran.list);
  expect(verifyWithdrawn(JSON.parse(readFileSync(join(TMP, "copy.json"), "utf8")), OTHER.cert)).toBeNull();
});
