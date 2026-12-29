import { expect, test } from "bun:test";
import { fetchError } from "../src/hub/work/landing_rules.ts";
import { outsideRoots, REFUSED } from "../src/node/cmd/refusal.ts";

test("an empty issue key closes nothing, and its claim is matched at once", () => {
  // `indexOf("", n)` past the end answers the text's length, never -1: the loop over a key's places never ended. Run
  // in a process of its own, so a loop that doesn't end fails the test instead of hanging the run.
  expect("fixes".indexOf("", 9)).toBe(5);
  const script = `
    import { claimMatch, closes } from ${JSON.stringify(`${import.meta.dir}/../src/hub/work/landing_rules.ts`)};
    const landing = { repoKey: "github.com/acme/shop", base: "main", sha: "a", at: "", seenAt: "", route: "direct_push", subject: "feat: x", paths: [], claimIds: [] };
    const claim = { claimId: "C1", title: "y", keys: [{ issue: "" }], paths: [] };
    console.log(JSON.stringify([closes("fixes #12", ""), closes("", ""), claimMatch(claim, landing, "body") ?? null]));`;
  const run = Bun.spawnSync([process.execPath, "-e", script], { timeout: 4_000, stdout: "pipe", stderr: "pipe" });
  expect([run.exitCode, run.stdout.toString().trim(), run.stderr.toString()]).toEqual([0, "[false,false,null]", ""]);
});

test("a command the node never ran is told apart from a git that failed", () => {
  const gone = "/srv/shop does not exist on this machine";
  expect(fetchError(REFUSED + gone)).toEqual({ kind: "gone", why: gone });
  // The folder's name says nothing of why: only the node's own words do.
  const outside = outsideRoots("/srv/permission denied", ["/work"]);
  expect(fetchError(REFUSED + outside)).toEqual({ kind: "not_run", why: outside });
  expect(fetchError("fatal: '/srv/shop' does not exist on this machine").kind).not.toBe("gone");
});
