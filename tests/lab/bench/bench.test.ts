// `npm run bench:test --prefix tests/lab`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type Case, scrub } from "./cases.ts";
import { inDir, killAll } from "./procs.ts";
import { afterSendBack, GH_SHIM, nodeDirName, sandboxFor, transcriptUsage } from "./run_case.ts";

test("transcriptUsage: each assistant message once, by its session, a subagent's to its session, priced by model", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "bench-usage-"));
  try {
    const project = path.join(dir, "-home-x");
    fs.mkdirSync(path.join(project, "11111111-1111-1111-1111-111111111111", "subagents"), { recursive: true });
    const line = (id: string, model: string, u: Record<string, number>) => JSON.stringify({ type: "assistant", message: { id, model, usage: u } });
    fs.writeFileSync(
      path.join(project, "11111111-1111-1111-1111-111111111111.jsonl"),
      [line("m1", "claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 }), line("m1", "claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 }), '{"type":"user"}'].join("\n"),
    );
    fs.writeFileSync(path.join(project, "11111111-1111-1111-1111-111111111111", "subagents", "agent-1.jsonl"), line("m2", "claude-haiku-5-5", { output_tokens: 1_000_000 }));
    const out = transcriptUsage(dir);
    const u = out.get("11111111-1111-1111-1111-111111111111")!;
    assert.equal(out.size, 1);
    assert.equal(u.inputTokens, 1_000_000);
    assert.equal(u.outputTokens, 1_000_000);
    assert.equal(u.costUsd, 4 + 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scrub: keys, tokens, credentials, addresses and private hosts out; commits and paths stay", () => {
  const out = scrub(
    `token ghp_${"a1B2".repeat(6)} and sk-ant-${"x".repeat(20)}, https://me:pw@example.com/x, mail ada@example.com, 10.1.2.3 and 127.0.0.1, box.tail1234.ts.net, commit ${"0123456789abcdef".repeat(2)}abcdefab, path fleetd/src/hub/reviews/panel_rules.ts`,
    ["Ada"],
  );
  assert.doesNotMatch(out, /ghp_|sk-ant|me:pw|ada@|10\.1\.2\.3|ts\.net|\bAda\b/u);
  assert.match(out, /127\.0\.0\.1/u);
  assert.match(out, /0123456789abcdef0123456789abcdefabcdefab/u);
  assert.match(out, /fleetd\/src\/hub\/reviews\/panel_rules\.ts/u);
});

test("afterSendBack: a new head is reviewed; the same head checked again only when the check alone held it, at the gate", () => {
  assert.equal(afterSendBack("a1", undefined, false, true), "review");
  assert.equal(afterSendBack("b2", "a1", false, true), "review");
  // Sent back for its check alone after a node's backup push: the writer ran the check, and its push found nothing new.
  assert.equal(afterSendBack("a1", "a1", true, true), "recheck");
  // Sent back with findings and no fix pushed, or a check the bench runs itself (the same tree, the same answer).
  assert.equal(afterSendBack("a1", "a1", false, true), "stop");
  assert.equal(afterSendBack("a1", "a1", true, false), "stop");
});

test("GH_SHIM: refuses GitHub, but answers `gh auth token` from the environment as gh does", () => {
  const gh = (args: Array<string>, env: Record<string, string> = {}) => spawnSync("sh", ["-c", GH_SHIM, "gh", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
  // fleetd-cloud's test/hosted/github.test.ts: a lead's box hands gh its token in GH_TOKEN.
  assert.deepEqual([gh(["auth", "token"], { GH_TOKEN: "ghs_given" }).status, gh(["auth", "token"], { GH_TOKEN: "ghs_given" }).stdout], [0, "ghs_given\n"]);
  assert.equal(gh(["auth", "token"], { GITHUB_TOKEN: "ghs_other" }).stdout, "ghs_other\n");
  for (const [args, env] of [[["auth", "token"], {}], [["pr", "create"], { GH_TOKEN: "ghs_given" }], [["api", "repos/x/y"], {}]] as const) {
    const out = gh([...args], env);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /bench replay with no GitHub/u);
  }
});

test("killAll: a process left working in a replay's dir is killed, its tree left or not; one elsewhere is left alone", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "bench-procs-"));
  const other = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "bench-procs-other-"));
  fs.mkdirSync(path.join(dir, "check/sub"), { recursive: true });
  // As a check's test leaves one: in a subdir, out of its parent's tree (setsid), and the dir deleted under it.
  const left = spawn("cat", { cwd: path.join(dir, "check/sub"), detached: true });
  const elsewhere = spawn("cat", { cwd: other });
  t.after(() => {
    for (const p of [left, elsewhere]) p.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });
  await Promise.all([once(left, "spawn"), once(elsewhere, "spawn")]);
  fs.rmSync(path.join(dir, "check"), { recursive: true, force: true });
  const found = inDir(dir);
  assert.ok(found.length >= 1, "the process left in the dir is found");
  assert.ok(!found.includes(elsewhere.pid!) && !found.includes(process.pid));
  const exited = once(left, "exit");
  killAll([], [], [dir]);
  left.stdin.end();
  await exited;
  assert.equal(left.signalCode, "SIGKILL");
  assert.deepEqual(inDir(dir), []);
  assert.equal(elsewhere.exitCode === null && elsewhere.signalCode === null, true, "the one elsewhere still runs");
});

// A replay dir under the devbox user's home (an agent's TMPDIR is), which the sandbox hides with the rest of it.
const underHome = (process.env.TMPDIR ?? "").startsWith(`${fs.realpathSync(os.homedir())}/`);

test("sandboxFor: the replay's home at the user's own, its judge read-only, its temp writable, namespaces nestable", { skip: !underHome && "TMPDIR isn't under HOME" }, (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR!, "bench-sandbox-"));
  try {
    for (const d of ["home/src/fleetd", "git", "tmp", "lab", "bin", "judge"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, "home/marker"), "");
    fs.writeFileSync(path.join(dir, "judge/merged.diff"), "the diff\n");
    const prefix = sandboxFor({ repo: "fleetd" } as Case, dir, [process.execPath], nodeDirName());
    if (prefix.length === 0) return t.skip("this devbox can't make user namespaces");
    const script = [
      'ls -A "$HOME"',
      `cat '${dir}/judge/merged.diff'`,
      `touch '${dir}/judge/x' 2>/dev/null || echo judge-ro`,
      `touch '${dir}/tmp/x' && echo tmp-rw`,
      "unshare --user true && echo nested",
      "id -u",
    ].join("; echo; ");
    const out = spawnSync(prefix[0]!, [...prefix.slice(1), "sh", "-c", script], { encoding: "utf8", env: { PATH: process.env.PATH!, HOME: os.homedir() } });
    assert.equal(out.status, 0, out.stderr);
    const [listing, ...rest] = out.stdout.split("\n\n");
    const scratch = path.relative(fs.realpathSync(os.homedir()), dir).split(path.sep)[0]!;
    assert.deepEqual(
      listing!.split("\n").filter((e) => !e.startsWith(".")),
      [...new Set(["marker", "src", scratch].filter((name) => !name.startsWith(".")))].sort(),
    );
    assert.deepEqual(rest.map((l) => l.trim()), ["the diff", "judge-ro", "tmp-rw", "nested", String(process.getuid?.())]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
