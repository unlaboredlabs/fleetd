// .github/release/replace.sh against a release kept as a directory, with a server that hands its files out as GitHub
// does: a name that isn't there is a 404, and a download ends where the file it is of is deleted. Beside it the way
// before it, `gh release upload --clobber`, which on Dec 25 broke two downloads of the Mac app in the middle and had
// its address answer 404 for two minutes.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tempHome } from "./helpers.ts";
import { RELEASE_ASSETS } from "./release_stand_in.ts";

setDefaultTimeout(60_000);
const home = tempHome();
afterAll(home.done);
const REPLACE = join(import.meta.dir, "../../.github/release/replace.sh");

/** `gh` over `$RELEASE`: each upload takes as long as `$SLOW` says, with the name it replaces gone from the start, or
 * fails for the file named `$FAILS`. The first `$REFUSED` renames are refused, and reading it fails with `$UNREAD`.
 * A rename to a name that starts as `$HOLDS` waits first, from `$HELD` being there until `$HELD.go` is. `$LOG` holds what it did, each line when it was done. */
const GH = `#!/usr/bin/env bash
${RELEASE_ASSETS}
did() { echo "$(jq -n 'now * 1000 | floor') $*" >> "$LOG"; }
case "$1 $2" in
  "release view") if [ -n "\${UNREAD:-}" ]; then echo "$UNREAD" >&2; exit 1; fi; release_assets "$RELEASE" ;;
  "release upload")
    shift 3
    for f in "$@"; do
      [ "$f" != --clobber ] || continue
      name="$(basename "$f")"
      rm -f "$RELEASE/$name"
      if [ -n "\${UNBLOCK_ON:-}" ] && [[ "$name" == *"$UNBLOCK_ON" ]]; then : > "$RELEASE/../unblock"; fi
      if [ -n "\${HOLD_FILE:-}" ] && [[ "$name" == *"$HOLD_FILE" ]]; then
        i=0; while [ ! -e "$RELEASE/../unblock" ] && [ "$i" -lt 150 ]; do sleep 0.02; i=$((i + 1)); done
        if [ -e "$RELEASE/../unblock" ]; then did "unblocked $name"; else did "blocked $name"; fi
      else
        sleep "$SLOW"
      fi
      case "$name" in *"\${FAILS:-/}") echo "HTTP 502: upload failed" >&2; exit 1 ;; esac
      cp "$f" "$RELEASE/.$name" && mv "$RELEASE/.$name" "$RELEASE/$name"
      did "up $name"
    done ;;
  "release download") cp "$RELEASE/$5" "$7/" ;;
  "api -X")
    did "ask $3 $6"
    if [ -n "\${HOLDS:-}" ] && [[ "$6" == "name=$HOLDS"* ]]; then : > "$HELD"; while [ ! -e "$HELD.go" ]; do sleep 0.01; done; fi
    if [ "$3" = PATCH ] && [ "$(grep -c "ask PATCH" "$LOG")" -le "\${REFUSED:-0}" ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi
    shift; release_asset_api "$@" || exit 1; did "$2 $5" ;;
  *) echo "unknown $*" >&2; exit 1 ;;
esac
`;

let releases = 0;
/** A release holding `files`, and what a test does with it. */
function release(files: Record<string, string>) {
  const root = join(home.dir, `release-${releases++}`);
  const dir = join(root, "edge");
  for (const d of ["bin", "edge", "gone", "new"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "bin/gh"), GH, { mode: 0o755 });
  writeFileSync(join(root, "log"), "");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const run = (cmd: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn(cmd, {
      cwd: root,
      env: { PATH: `${root}/bin:${process.env.PATH ?? "/usr/bin:/bin"}`, TMPDIR: process.env.TMPDIR ?? "/tmp", RELEASE: dir, GONE: join(root, "gone"), LOG: join(root, "log"), SLOW: "0", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(([status, out, err]) => ({ status, said: out + err }));
  };
  /** The new files, each in a directory of its own, so two of one name can be sent. */
  const made = (text: Record<string, string>, by = "a") =>
    Object.entries(text).map(([name, bytes]) => {
      mkdirSync(join(root, "new", by), { recursive: true });
      writeFileSync(join(root, "new", by, name), bytes);
      return join(root, "new", by, name);
    });
  return {
    dir,
    made,
    run,
    replace: (paths: string[], env?: Record<string, string>) => run(["bash", REPLACE, "edge", ...paths], env),
    names: () => readdirSync(dir).sort(),
    read: (name: string) => readFileSync(join(dir, name), "utf8"),
    log: () => readFileSync(join(root, "log"), "utf8").trim().split("\n").filter(Boolean),
  };
}

/** Hands out `dir`'s files. A download asked for with `?held` stops after its first 64 KB until `go` is called. */
function serve(dir: string) {
  let go = () => {};
  const held = new Promise<void>((r) => (go = r));
  // Kept open to the end: a file with no name left was deleted, and one renamed meanwhile still has one.
  const open: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const path = join(dir, basename(url.pathname));
      let bytes: Buffer, file: number;
      try {
        file = openSync(path, "r");
        open.push(file);
        bytes = readFileSync(file);
      } catch {
        return new Response("Not Found", { status: 404 });
      }
      let at = 0;
      const body = new ReadableStream({
        async pull(out) {
          if (at > 0 && url.search === "?held") await held;
          // GitHub's storage stops in the middle of a file that was deleted.
          if (fstatSync(file).nlink === 0) return out.error(new Error("deleted"));
          out.enqueue(bytes.subarray(at, at + 65_536));
          at += 65_536;
          if (at >= bytes.length) out.close();
        },
      });
      return new Response(body);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, go: () => go(), stop: () => (server.stop(true), open.forEach((f) => closeSync(f))) };
}

const DMG = "fleetd-desktop-macos-universal.dmg";
const [OLD, NEW] = ["the old app".repeat(200_000), "the new app!".repeat(200_000)];

/** What a visitor meets while `change` puts NEW under DMG's name: every answer the address gave meanwhile, and how the
 * download begun just before it ended. */
async function visited(change: (r: ReturnType<typeof release>, path: string) => Promise<{ status: number }>) {
  const r = release({ [DMG]: OLD });
  const site = serve(r.dir);
  try {
    const begun = await fetch(`${site.url}/${DMG}?held`);
    const reader = begun.body!.getReader();
    let got = Buffer.from((await reader.read()).value!);
    const answers: { at: number; end: number; got: "old" | "new" | "missing" | "broken" }[] = [];
    let done = false;
    const watch = (async () => {
      while (!done) {
        const at = Date.now();
        const text = await fetch(`${site.url}/${DMG}`).then(async (a) => (a.ok ? await a.text() : "missing"), () => "broken").catch(() => "broken");
        answers.push({ at, end: Date.now(), got: text === OLD ? "old" : text === NEW ? "new" : text === "missing" ? "missing" : "broken" });
        await Bun.sleep(5);
      }
    })();
    const { status } = await change(r, r.made({ [DMG]: NEW })[0]!);
    done = true;
    await watch;
    site.go();
    let ended = true;
    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) got = Buffer.concat([got, next.value]);
    } catch {
      ended = false;
    }
    return { r, status, answers, begun: ended && got.toString() === OLD ? "whole" : "broken off" };
  } finally {
    site.stop();
  }
}

test("the old way: the address answers 404 for as long as the new file takes to go up, and a download under way breaks off", async () => {
  const { status, answers, begun } = await visited((r, path) => r.run(["gh", "release", "upload", "edge", path, "--clobber"], { SLOW: "1" }));
  expect([status, begun]).toEqual([0, "broken off"]);
  const missing = answers.filter((a) => a.got === "missing");
  expect(missing.at(-1)!.at - missing[0]!.at).toBeGreaterThan(800);
});

test("replace.sh: the address gives the old file until the new one is whole there, and a download under way ends", async () => {
  const { r, status, answers, begun } = await visited((r, path) => r.replace([path], { SLOW: "1" }));
  expect([status, begun]).toEqual([0, "whole"]);
  const log = r.log().map((l) => ({ at: Number(l.split(" ")[0]), did: l.slice(l.indexOf(" ") + 1) }));
  // The new file is up before the old one's name is touched.
  expect(log.map((l) => l.did.replace(/\d{8}T\d{6}Z-\d+/, "<time>-<id>"))).toEqual([
    `up next-<time>-<id>-${DMG}`,
    ...["ask PATCH", "PATCH"].map((c) => `${c} name=old-<time>-<id>-${DMG}`),
    ...["ask PATCH", "PATCH"].map((c) => `${c} name=${DMG}`),
  ]);
  // Asked while the new file goes up: the old one, every time. Nobody ever gets half a file, and only an ask between
  // the two names finds none.
  const [taken, given] = [log[1]!.at, log[4]!.at];
  const during = answers.filter((a) => a.end < taken);
  expect([during.length > 10, new Set(during.map((a) => a.got))]).toEqual([true, new Set(["old"])]);
  expect(answers.filter((a) => a.got === "broken" || (a.got === "missing" && (a.end < taken || a.at > given)))).toEqual([]);
  expect(r.read(DMG)).toBe(NEW);
  // What was replaced is still there, for the downloads begun on it.
  expect(r.names()).toEqual([DMG, expect.stringMatching(new RegExp(`^old-\\d{8}T\\d{6}Z-\\d+-${DMG}$`))]);
});

test("a new file goes up under its own name at once, and one the release holds already is left alone", async () => {
  const r = release({ "latest-mac.yml": "one\n" });
  expect((await r.replace(r.made({ "latest-mac.yml": "one\n", "latest-linux.yml": "two\n" }))).status).toBe(0);
  expect(r.log().map((l) => l.replace(/^\d+ /, ""))).toEqual(["up latest-linux.yml"]);
  expect(r.names()).toEqual(["latest-linux.yml", "latest-mac.yml"]);
});

test("when one file fails to go up, none of them is replaced", async () => {
  const r = release({ [DMG]: OLD, "release.json": "old\n" });
  const ran = await r.replace(r.made({ [DMG]: NEW, "release.json": "new\n" }), { FAILS: DMG });
  expect([ran.status, ran.said]).toEqual([1, expect.stringContaining("nothing there was replaced")]);
  expect([r.read(DMG) === OLD, r.read("release.json")]).toEqual([true, "old\n"]);
});

test("a replaced file stays 90 minutes, a small one 20, and then goes: a release holds only so many", async () => {
  const ago = (minutes: number) => `${new Date(Date.now() - minutes * 60_000).toISOString().replace(/[-:]|\.\d+/g, "")}-17`;
  const kept = [`old-${ago(85)}-${DMG}`, `next-${ago(85)}-${DMG}`, `old-${ago(15)}-release.json`];
  const due = [`old-${ago(95)}-${DMG}`, `next-${ago(95)}-${DMG}`, `old-${ago(25)}-release.json`];
  const others = ["old-glory.txt", "next-steps.md"];
  const r = release(Object.fromEntries([...kept, ...due, ...others, "release.json"].map((n) => [n, n.endsWith(".dmg") ? OLD : "old\n"])));
  expect((await r.replace(r.made({ "release.json": "new\n" }))).status).toBe(0);
  expect(r.names().filter((n) => n !== "release.json" && !(n.endsWith("-release.json") && !kept.includes(n) && !due.includes(n)))).toEqual([...kept, ...others].sort());
  expect(r.read("release.json")).toBe("new\n");
});

test("a list whose name a killed call left free gets it back from whichever call comes next, before the old file is cleared away", async () => {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/[-:]|\.\d+/g, "");
  const left = { [`old-${at(40)}-11-rollout.signed`]: "older", [`old-${at(30)}-121-rollout.signed`]: "last", [`next-${at(30)}-12-rollout.signed`]: "never out", [`old-${at(30)}-131-app.zip`]: "taken off on purpose" };
  for (const call of [["--mend", "edge"], ["edge"]]) {
    const r = release(left);
    const ran = await r.run(["bash", REPLACE, ...call, ...(call.length === 1 ? r.made({ other: "x" }) : [])]);
    expect([call, ran.status, r.read("rollout.signed"), r.names().includes("app.zip")]).toEqual([call, 0, "last", false]);
  }
  // One that is there stays as it is, and so does a release with none.
  const r = release({ ...left, "rollout.signed": "now" });
  expect([(await r.run(["bash", REPLACE, "--mend", "edge"])).status, r.read("rollout.signed"), r.log()]).toEqual([0, "now", []]);
});

test("a name GitHub doesn't give back is asked for again, and nothing is sent or cleared away while it is free", async () => {
  const at = new Date(Date.now() - 30 * 60_000).toISOString().replace(/[-:]|\.\d+/g, "");
  const left = { "rollout.json": "last", [`old-${at}-121-rollout.signed`]: "last", [`next-${at}-12-rollout.signed`]: "never out" };
  const once = release(left);
  expect([(await once.replace(once.made({ other: "x" }), { REFUSED: "1" })).status, once.read("rollout.signed"), once.read("other")]).toEqual([0, "last", "x"]);
  const r = release(left);
  const ran = await r.replace(r.made({ other: "x" }), { REFUSED: "99" });
  expect([ran.status, ran.said, r.names()]).toEqual([1, expect.stringContaining("edge is still without its rollout.signed"), Object.keys(left).sort()]);
  expect([(await r.run(["bash", REPLACE, "--mend", "edge"])).status, r.read("rollout.signed")]).toEqual([0, "last"]);
});

test("a release that can't be read isn't taken for one with nothing to give back", async () => {
  const r = release({});
  expect((await r.run(["bash", REPLACE, "--mend", "edge"], { UNREAD: "release not found" })).status).toBe(0);
  expect((await r.run(["bash", REPLACE, "--mend", "edge"], { UNREAD: "HTTP 502: Bad Gateway" })).status).toBe(1);
});

test("a pinned file goes 2 hours after the next of its kind came, however old it is, and never before", () => {
  const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+/, "");
  const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(16));
  const assets = Object.entries({
    // Current for days, and replaced an hour ago: someone is still downloading it.
    [`fleetd-bun-linux-x64-${a}`]: 90, [`fleetd-bun-linux-x64-${b}`]: 1,
    // Replaced 3 hours ago, and the one it was replaced by an hour ago.
    [`fleetd-desktop-macos-universal-${a}.zip`]: 9, [`fleetd-desktop-macos-universal-${b}.zip`]: 3, [`fleetd-desktop-macos-universal-${c}.zip`]: 1,
    // Nothing came after it.
    [`fleetd-desktop-linux-x86_64-${a}.AppImage`]: 500,
    [`renderer-0.9.1-${a}.bin`]: 9, [`renderer-0.9.2-${b}.bin`]: 3, [`web-2c87852-${a}.bin`]: 60, [`web-a6cba04-${b}.bin`]: 3, "release.json": 90,
  }).map(([name, hours]) => ({ name, createdAt: at(hours) }));
  const superseded = (...args: string[]) =>
    Bun.spawnSync(["bash", "-c", '. "$0"; superseded "$@"', join(REPLACE, "../pinned.sh"), ...args], { stdin: Buffer.from(JSON.stringify({ assets })) }).stdout.toString().split("\n").filter(Boolean).sort();
  expect(superseded("^fleetd-")).toEqual([`fleetd-desktop-macos-universal-${a}.zip`]);
  expect(superseded("^renderer-")).toEqual([`renderer-0.9.1-${a}.bin`]);
  expect([superseded("^web-"), superseded("^web-", "48")]).toEqual([[`web-2c87852-${a}.bin`], []]);
});

test("two that cross end with one of their files under the name, whole", async () => {
  const r = release({ "rollout.json": "old\n" });
  const ran = await Promise.all(["a", "b", "c"].map((by) => r.replace(r.made({ "rollout.json": `${by}\n` }, by))));
  expect(ran.map((x) => x.status)).toEqual([0, 0, 0]);
  expect(["a\n", "b\n", "c\n"]).toContain(r.read("rollout.json"));
  // Nothing was lost on the way: the others wait under the name they were replaced as.
  expect(r.names().filter((n) => n.startsWith("old-")).map(r.read).sort().join("")).toBe(["a\n", "b\n", "c\n", "old\n"].filter((x) => x !== r.read("rollout.json")).join(""));
});

test("of two made from the same file, one takes its name; the other changes nothing and says so", async () => {
  const r = release({ "rollout.signed": "read\n" });
  const [read] = r.made({ "rollout.signed": "read\n" }, "read");
  const over = (by: string) => r.run(["bash", REPLACE, "--over", read!, "edge", ...r.made({ "rollout.signed": `${by}\n` }, by)]);
  const ran = await Promise.all(["a", "b", "c"].map(over));
  expect(ran.map((x) => x.status).sort()).toEqual([0, 3, 3]);
  const won = ["a", "b", "c"][ran.findIndex((x) => x.status === 0)]!;
  expect(r.read("rollout.signed")).toBe(`${won}\n`);
  // One that comes later with the file as it was before is refused before it sends anything; its own once more is fine.
  const before = r.names();
  expect([(await over("d")).status, r.names()]).toEqual([3, before]);
  expect((await over(won)).status).toBe(0);
});

/** Runs of `replace.sh --over` on one release, each from the file it read, that a test can hold right before a rename. */
function turns(name: string, files: Record<string, string>) {
  const r = release(files);
  const held = (by: string) => join(r.dir, "..", `held-${by}`);
  const over = (by: string, read: string, holds?: string, turnS = "60") =>
    r.run(["bash", REPLACE, "--over", r.made({ [name]: read }, `${by}-read`)[0]!, "edge", ...r.made({ [name]: `${by}\n` }, by)], { TURN_S: turnS, ...(holds === undefined ? {} : { HOLDS: holds, HELD: held(by) }) });
  const until = async (ok: () => boolean) => { while (!ok()) await Bun.sleep(5); };
  return { r, over, holding: (by: string) => until(() => existsSync(held(by))), go: (by: string) => writeFileSync(`${held(by)}.go`, ""), until };
}
/** What `name` was last, by the names the files it replaced have. */
const lastOld = (r: ReturnType<typeof release>, name: string) => r.read(r.names().filter((n) => n.startsWith("old-") && n.endsWith(`-${name}`)).at(-1)!);

for (const name of ["rollout.signed", "phone.json"])
  test(`${name}: a write that begins while another is between the two names changes nothing once that one is through`, async () => {
    const { r, over, holding, go, until } = turns(name, { [name]: "read\n" });
    const halt = over("halt", "read\n", name);
    await holding("halt");
    expect(r.names()).not.toContain(name);
    const stale = over("stale", "read\n");
    // It has looked at the release, and waits: to give the name back, or for its turn.
    await until(() => r.names().some((n) => n.startsWith("next-2")));
    go("halt");
    expect([(await halt).status, (await stale).status, r.read(name)]).toEqual([0, 3, "halt\n"]);
    expect(r.names().filter((n) => n.startsWith("next-"))).toEqual([]);
  });

test("a write held up right before it changes the names, for longer than a turn, undoes nothing, whenever it goes on", async () => {
  for (const into of ["the gap of a later write", "a list that is there"]) {
    const { r, over, holding, go } = turns("rollout.signed", { "rollout.signed": "read\n" });
    const late = over("late", "read\n", "old-");
    await holding("late");
    expect((await over("halt", "read\n", undefined, "1")).status).toBe(0);
    const tick = over("tick", "halt\n", "rollout.signed");
    await holding("tick");
    if (into === "a list that is there") { go("tick"); await tick; }
    go("late");
    expect([into, (await late).status]).toEqual([into, 3]);
    go("tick");
    // The file before the last stays the last one a killed call would be given back.
    expect([into, (await tick).status, r.read("rollout.signed"), lastOld(r, "rollout.signed")]).toEqual([into, 0, "tick\n", "halt\n"]);
  }
});

test("a name given back late, or while another call has its turn, never puts an older list over a newer one", async () => {
  const { r, over, holding, go } = turns("rollout.signed", { "old-20270101T000000Z-1-rollout.signed": "read\n" });
  const mend = r.run(["bash", REPLACE, "--mend", "edge"], { TURN_S: "60", HOLDS: "rollout.signed", HELD: join(r.dir, "../held-mend") });
  await holding("mend");
  expect((await over("halt", "read\n", undefined, "1")).status).toBe(0);
  const tick = over("tick", "halt\n", "rollout.signed");
  await holding("tick");
  go("mend");
  // The name is free for as long as the tick is held, so this one says so; it put nothing there.
  expect([(await mend).status, r.names().includes("rollout.signed")]).toEqual([1, false]);
  go("tick");
  expect([(await tick).status, r.read("rollout.signed")]).toEqual([0, "tick\n"]);
});

test("a call killed in its turn holds up the next one for as long as a turn can take, and no longer", async () => {
  const left = { "old-20270101T000000Z-1-rollout.signed": "last\n", "next-99999999T999999Z-0-rollout.signed": "never out\n" };
  const { r, over } = turns("rollout.signed", left);
  expect([(await over("next", "last\n", undefined, "1")).status, r.read("rollout.signed")]).toEqual([0, "next\n"]);
  expect(Object.keys(left).filter((n) => n.startsWith("next-") && r.names().includes(n))).toEqual([]);
});

test("a file made when the release had none goes up only while there still is none", async () => {
  const { r, over } = turns("phone.json", {});
  expect([(await over("first", "")).status, r.read("phone.json")]).toEqual([0, "first\n"]);
  expect([(await over("second", "")).status, r.read("phone.json")]).toEqual([3, "first\n"]);
});

test("a slow large upload in slot 1 does not head-of-line-block the rest of a >6-file batch", async () => {
  const big = "x".repeat(1_000_005);
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`asset-${i + 1}.bin`, `${i + 1}-${big}`]));
  const r = release({});
  const ran = await r.replace(r.made(files), { HOLD_FILE: "asset-1.bin", UNBLOCK_ON: "asset-8.bin" });
  expect(ran.status).toBe(0);
  const events = r.log().map((l) => l.replace(/^\d+ /, ""));
  // asset-8.bin starts and unblocks asset-1.bin while asset-1.bin is still in flight; head-of-line waiting on slot 0
  // would stall asset-7 and asset-8 until asset-1 timed out ("blocked asset-1.bin").
  expect(events).toContain("unblocked asset-1.bin");
  expect(events).not.toContain("blocked asset-1.bin");
  expect(r.names()).toHaveLength(8);
});

test("side_by_side does not falsely fail when wait -n reaps two jobs at once and later returns 127, and still reports real failures", () => {
  const scripts = [REPLACE, join(REPLACE, "../web-prune.sh")];
  for (const script of scripts) {
    // Reproduces bash 4.4-5.2's double-reap on `wait -n`: reaping two finished jobs in one `wait -n` leaves a
    // subsequent `wait -n` with no child left (exit 127) even when every job succeeded.
    const harness = `
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
eval "$(sed -n '/^side_by_side()/,/^}/p' "$1")"
wait() {
  if [ "\${1:-}" = -n ]; then
    builtin wait -n || return $?
    builtin wait -n 2>/dev/null || true
    return 0
  fi
  builtin wait "$@"
}
ok() { /bin/true; }
fail7() { [ "$1" != 7 ]; }
side_by_side ok 1 2 3 4 5 6 7 8 9 10
if side_by_side fail7 1 2 3 4 5 6 7 8 9 10; then
  echo "expected fail7 to fail" >&2
  exit 2
fi
`;
    const proc = Bun.spawnSync(["bash", "-c", harness, "--", script], { stdout: "pipe", stderr: "pipe" });
    expect([basename(script), proc.exitCode, proc.stderr.toString()]).toEqual([basename(script), 0, ""]);
  }
});
