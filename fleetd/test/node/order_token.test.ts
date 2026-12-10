// Agents' `git` and `gh` (node/order_token.ts): each call takes its order's GitHub token as the node holds it now, and
// says plainly when that is a placeholder GitHub refuses. A stand-in git and gh print the token they were run with.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BLOCKED_TOKEN, UNRENEWED_TOKEN } from "../../src/shared/github_placeholders.ts";
import { addToPath, BLOCKED_LINE, binDir, ORDER_SCRIPT_ENV, renewFor, UNRENEWED_LINE } from "../../src/node/order_token.ts";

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
  // A stand-in fleetd: `github-token renew` as the node answers it once the hub renewed the order's token (its script
  // rewritten), or refuses with why when `refuse` exists. Each ask is counted.
  const fleetd = join(root, "fleetd");
  writeFileSync(
    fleetd,
    `#!/bin/sh\necho "$*" >> ${root}/asked\nif [ -e ${root}/meanwhile ]; then printf "export GH_TOKEN='ghs_from_another_ask'\\n" > ${order}; fi\nif [ -e ${root}/refuse ]; then echo "fleetd: GitHub answered 500" >&2; exit 1; fi\nprintf "export GH_TOKEN='ghs_renewed_now'\\n" > ${order}\n`,
  );
  chmodSync(fleetd, 0o755);
  const env: Record<string, string> = { PATH: `${tools}:/usr/bin:/bin` };
  addToPath(home, env, order, [fleetd]);
  const hold = (token: string) => writeFileSync(order, `export GH_TOKEN='${token}'\nexport OTHER='x'\n`);
  /** `name args` as an agent's shell holding `shellToken` (its spawn's) runs it, with the node's socket named or not. */
  const run = (name: string, args: string[], shellToken = "ghs_at_spawn", sock = true) => {
    const r = Bun.spawnSync(["sh", "-c", `exec ${name} "$@"`, "sh", ...args], {
      env: { ...env, GH_TOKEN: shellToken, ...(sock ? { FLEETD_NODE_SOCK: join(root, "node.sock") } : {}) },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const asked = () => (existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8").trim().split("\n") : []);
  const refuse = () => writeFileSync(join(root, "refuse"), "");
  /** Another of the order's agents' asks brings a token while this one's is refused. */
  const meanwhile = () => writeFileSync(join(root, "meanwhile"), "");
  return { home, env, order, hold, run, asked, refuse, meanwhile };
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

test("a placeholder for want of a token: a push asks the workspace for one now, and goes out with it", () => {
  const m = machine();
  m.hold(UNRENEWED_TOKEN);
  // Nothing that stays on the machine asks.
  expect(m.run("git", ["status"])).toEqual({ code: 0, out: `git ${UNRENEWED_TOKEN}`, err: "" });
  expect(m.asked()).toEqual([]);
  const push = m.run("git", ["-C", "/tmp", "push", "-u", "origin", "HEAD"]);
  expect(push).toEqual({ code: 0, out: "git ghs_renewed_now", err: "" });
  expect(m.asked()).toEqual(["github-token renew"]);
  // Renewed: the next call reads it, and asks nothing.
  expect(m.run("gh", ["pr", "create"]).out).toBe("gh ghs_renewed_now");
  expect(m.asked()).toEqual(["github-token renew"]);
});

test("a placeholder the workspace can't renew now, or one for a GitHub taken back, says why GitHub refuses it", () => {
  const m = machine();
  m.hold(UNRENEWED_TOKEN);
  m.refuse();
  const push = m.run("git", ["push"]);
  expect(push.out).toBe(`git ${UNRENEWED_TOKEN}`);
  expect(push.err.trim().split("\n")).toEqual(["fleetd: GitHub answered 500", UNRENEWED_LINE]);
  expect(m.run("git", ["status"]).err).toBe("");
  // With no node to ask (a shell outside fleetd's sessions): said at once.
  expect(m.run("gh", ["pr", "create"], "x", false).err.trim()).toBe(UNRENEWED_LINE);
  expect(m.asked()).toEqual(["github-token renew"]);
  // A token taken back is the person's to connect again: the workspace isn't asked.
  m.hold(BLOCKED_TOKEN);
  expect(m.run("git", ["fetch"]).err.trim()).toBe(BLOCKED_LINE);
  expect(m.asked()).toEqual(["github-token renew"]);
});

test("an ask refused while another agent's ask brought the token: the push reads it, and goes out saying nothing", () => {
  const m = machine();
  m.hold(UNRENEWED_TOKEN);
  m.refuse();
  m.meanwhile();
  expect(m.run("git", ["push"])).toEqual({ code: 0, out: "git ghs_from_another_ask", err: "" });
  expect(m.asked()).toEqual(["github-token renew"]);
});

test("a wrapper never runs another fleetd wrapper as the tool, and says so when there is no real one", () => {
  const m = machine();
  m.hold("ghs_first");
  // Another node's wrappers, earlier on PATH than the real git: passed over.
  const other = join(m.home, "..", "other-home");
  mkdirSync(other);
  const env2: Record<string, string> = { PATH: m.env.PATH! };
  addToPath(other, env2, m.order, ["/bin/false"]);
  const r = Bun.spawnSync(["git", "push"], { env: { ...env2 }, stdout: "pipe", stderr: "pipe" });
  expect(r.stdout.toString()).toBe("git ghs_first");
  const none = Bun.spawnSync([join(binDir(m.home), "git"), "push"], { env: { PATH: "/nonexistent" }, stdout: "pipe", stderr: "pipe" });
  expect(none.exitCode).toBe(127);
  expect(none.stderr.toString()).toContain("no git on PATH");
});

test("a session in a hosted box has the renewed token in its box before its ask is answered, and none sent for a refusal", async () => {
  const events: string[] = [];
  const toBox = async (session: string) => {
    events.push(`box ${session}`);
  };
  const yes = await renewFor("s1", async () => (events.push("hub"), { renewed: "yes" }), toBox);
  expect(yes).toEqual({ renewed: "yes" });
  expect(events).toEqual(["hub", "box s1"]);
  expect(await renewFor("s1", async () => ({ renewed: "no", problem: "GitHub answered 500" }), toBox)).toEqual({ renewed: "no", problem: "GitHub answered 500" });
  expect(events).toEqual(["hub", "box s1"]);
  // A box that can't take it now: the answer stands, and the box's next look sends it.
  const warn = console.warn;
  console.warn = () => {};
  try {
    expect(await renewFor("s2", async () => ({ renewed: "yes" }), async () => Promise.reject(new Error("link down")))).toEqual({ renewed: "yes" });
  } finally {
    console.warn = warn;
  }
});
