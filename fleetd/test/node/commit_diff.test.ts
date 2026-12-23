// A commit's whole diff from the checkout's own git (node/actions/commit_diff.ts), which a review's credit hangs on
// where the repo's host gives none: all of it, the same whatever git is configured to, or an error. And the token of
// the repo's host, for this read and for the train's own git there.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stablePatchId } from "../../src/hub/train/github.ts";
import { commitDiff } from "../../src/node/actions/commit_diff.ts";
import { runCmdCheck } from "../../src/node/cmd/index.ts";
import { COMMIT_DIFF_MAX_BYTES } from "../../src/shared/sessions.ts";

setDefaultTimeout(30_000);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const ENV = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

function repos() {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-commit-diff-"));
  dirs.push(root);
  const sh = (cwd: string, cmd: string) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...ENV, HOME: root }, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  const work = join(root, "work");
  const checkout = join(root, "checkout");
  sh(root, "git init -q --bare -b main origin.git && git init -q -b main work");
  sh(work, "git remote add origin ../origin.git && seq 1 40 > a.txt && printf 'x\\0y' > b.bin && echo go > run.sh && git add -A && git commit -qm base && git push -q origin main");
  sh(root, "git clone -q origin.git checkout");
  return { root, work, checkout, sh };
}

test("the diff has every kind of change in it, binary and mode ones too, and commits the checkout lacks are fetched", async () => {
  const r = repos();
  const base = r.sh(r.work, "git rev-parse HEAD");
  r.sh(r.work, "git checkout -q -b pr && sed -i 's/^20$/twenty/' a.txt && printf 'x\\0z' > b.bin && chmod +x run.sh && echo 'ünï' > 'ü.txt' && git add -A && git commit -qm change && git push -q origin pr");
  const head = r.sh(r.work, "git rev-parse HEAD");
  // main went on meanwhile: the diff is against where the PR left it.
  r.sh(r.work, "git checkout -q main && echo later > later.txt && git add -A && git commit -qm later && git push -q origin main");
  const main = r.sh(r.work, "git rev-parse HEAD");
  const diff = await commitDiff(r.checkout, head, main);
  expect(diff).toContain("+twenty");
  expect(diff).toMatch(/index [0-9a-f]{40}\.\.[0-9a-f]{40}.*\nBinary files a\/b\.bin and b\/b\.bin differ/);
  expect(diff).toContain("old mode 100644\nnew mode 100755");
  expect(diff).not.toContain("later");
  expect(await commitDiff(r.checkout, head)).toBe(diff);
  // Whatever the machine's or the repo's git is told of diffs.
  r.sh(r.checkout, "git config diff.noprefix true && git config diff.context 0 && git config diff.algorithm patience && git config core.quotePath false && git config diff.external /bin/false && git config color.ui always");
  expect(await commitDiff(r.checkout, head, base)).toBe(diff);
  // Rebased onto the later main it is another commit with the same patch.
  r.sh(r.work, "git checkout -q pr && git rebase -q main && git push -qf origin pr");
  const moved = r.sh(r.work, "git rev-parse HEAD");
  expect(moved).not.toBe(head);
  expect(await stablePatchId(await commitDiff(r.checkout, moved, main))).toBe(await stablePatchId(diff));
});

test("a commit no remote has, one with no base in common, and a diff too large to send whole are errors, never a part", async () => {
  const r = repos();
  const main = r.sh(r.work, "git rev-parse HEAD");
  const said = (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);
  expect(await said(commitDiff(r.checkout, "d".repeat(40), main))).toContain("is not on origin");
  expect(await said(commitDiff(r.checkout, "main", main))).toBe("commit_diff takes full commit ids");
  r.sh(r.work, "git checkout -q --orphan alone && git commit -qm alone && git push -q origin alone");
  const alone = r.sh(r.work, "git rev-parse HEAD");
  expect(await said(commitDiff(r.checkout, alone, main))).toContain("have no merge base here");
  expect(await said(commitDiff(r.checkout, alone))).toContain("has no parent here");
  r.sh(r.work, "git checkout -qf main");
  writeFileSync(join(r.work, "big.txt"), `${"x".repeat(99)}\n`.repeat(COMMIT_DIFF_MAX_BYTES / 100 + 1));
  r.sh(r.work, "git add -A && git commit -qm big && git push -q origin main");
  expect(await said(commitDiff(r.checkout, r.sh(r.work, "git rev-parse HEAD")))).toContain("is over 8 MB");
});

test("the train's own git gets the host's token, out of its command line and output, and nothing but git gets one", async () => {
  const r = repos();
  const token = "gct_standin0token1for2the3train";
  mkdirSync(join(r.root, "bin"));
  // Says what git was given, as a hook or a trace would.
  r.sh(r.checkout, `git config alias.said '!printf "%s %s" "$FLEETD_GIT_TOKEN" "$GIT_CONFIG_KEY_1"'`);
  const ran = await runCmdCheck({ id: "1", cwd: r.checkout, argv: ["git", "said"], timeoutSec: 20 }, [r.root], undefined, undefined, token);
  expect(ran.exitCode).toBe(0);
  expect(ran.outputTail).toBe("[secret] credential.https://git.cafe.helper");
  const other = await runCmdCheck({ id: "2", cwd: r.checkout, argv: ["sh", "-c", "env"], timeoutSec: 20 }, [r.root], undefined, undefined, token);
  expect(other.exitCode).toBeNull();
  expect(other.outputTail).toContain("only git takes a git host's token");
  const without = await runCmdCheck({ id: "3", cwd: r.checkout, argv: ["git", "said"], timeoutSec: 20 }, [r.root]);
  expect(without.outputTail.trim()).toBe("");
});
