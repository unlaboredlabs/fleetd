// Agents' `git` and `gh` (node/order_token.ts): each call takes its order's GitHub token as the node holds it now, and
// says plainly when that is a placeholder GitHub refuses. A stand-in git and gh print the token they were run with.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BLOCKED_TOKEN, UNRENEWED_TOKEN } from "../../src/shared/github_placeholders.ts";
import { addToPath, BLOCKED_LINE, binDir, ORDER_SCRIPT_ENV, UNRENEWED_LINE } from "../../src/node/order_token.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A node home, a dir of stand-in `git` and `gh` (each prints `GH_TOKEN`), and an order's script. */
function machine() {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-order-token-"));
  dirs.push(root);
  const tools = join(root, "tools");
  mkdirSync(tools);
  for (const name of ["git", "gh"]) {
    writeFileSync(join(tools, name), `#!/bin/sh\nprintf '%s %s' ${name} "\${GH_TOKEN:-}"\n`);
    chmodSync(join(tools, name), 0o755);
  }
  const home = join(root, "home");
  mkdirSync(home);
  const order = join(root, "W7.sh");
  const env: Record<string, string> = { PATH: `${tools}:/usr/bin:/bin` };
  addToPath(home, env, order);
  const hold = (token: string) => writeFileSync(order, `export GH_TOKEN='${token}'\nexport OTHER='x'\n`);
  /** `name args` as an agent's shell holding `shellToken` (its spawn's) runs it. */
  const run = (name: string, args: string[], shellToken = "ghs_at_spawn") => {
    const r = Bun.spawnSync(["sh", "-c", `exec ${name} "$@"`, "sh", ...args], {
      env: { ...env, GH_TOKEN: shellToken },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  return { home, env, order, hold, run };
}

test("an agent's git and gh run the real ones with the order's token as the node holds it at each call", () => {
  const m = machine();
  expect(m.env.PATH!.split(":")[0]).toBe(binDir(m.home));
  expect(m.env[ORDER_SCRIPT_ENV]).toBe(m.order);
  m.hold("ghs_first");
  expect(m.run("git", ["push"])).toEqual({ code: 0, out: "git ghs_first", err: "" });
  m.hold("ghs_renewed");
  expect(m.run("git", ["push"]).out).toBe("git ghs_renewed");
  expect(m.run("gh", ["pr", "list"]).out).toBe("gh ghs_renewed");
});

test("with no order's script yet, or none naming GH_TOKEN, commands keep their shell's token", () => {
  const m = machine();
  expect(m.run("git", ["push"]).out).toBe("git ghs_at_spawn");
  writeFileSync(m.order, "export OTHER='x'\n");
  expect(m.run("git", ["push"]).out).toBe("git ghs_at_spawn");
});

test("a placeholder token says why GitHub refuses it, on what reaches GitHub only", () => {
  const m = machine();
  m.hold(UNRENEWED_TOKEN);
  const push = m.run("git", ["-C", "/tmp", "push", "-u", "origin", "HEAD"]);
  expect(push.out).toBe(`git ${UNRENEWED_TOKEN}`);
  expect(push.err.trim()).toBe(UNRENEWED_LINE);
  expect(m.run("git", ["status"]).err).toBe("");
  expect(m.run("gh", ["pr", "create"]).err.trim()).toBe(UNRENEWED_LINE);
  m.hold(BLOCKED_TOKEN);
  expect(m.run("git", ["fetch"]).err.trim()).toBe(BLOCKED_LINE);
});

test("a wrapper never runs another fleetd wrapper as the tool, and says so when there is no real one", () => {
  const m = machine();
  m.hold("ghs_first");
  // Another node's wrappers, earlier on PATH than the real git: passed over.
  const other = join(m.home, "..", "other-home");
  mkdirSync(other);
  const env2: Record<string, string> = { PATH: m.env.PATH! };
  addToPath(other, env2, m.order);
  const r = Bun.spawnSync(["git", "push"], { env: { ...env2 }, stdout: "pipe", stderr: "pipe" });
  expect(r.stdout.toString()).toBe("git ghs_first");
  const none = Bun.spawnSync([join(binDir(m.home), "git"), "push"], { env: { PATH: "/nonexistent" }, stdout: "pipe", stderr: "pipe" });
  expect(none.exitCode).toBe(127);
  expect(none.stderr.toString()).toContain("no git on PATH");
});
