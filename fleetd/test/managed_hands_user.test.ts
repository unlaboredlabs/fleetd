// `User` (src/managed/hands/user.ts): starting another agent (and constructing another `User`) never aborts the
// process after threads spawned inside `User.as()` inherited empty capabilities, and `User.as()` keeps its rights
// and fail-closed guarantees.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { User } from "../src/managed/hands/user.ts";

const CHILD = join(import.meta.dir, "hands-user.ts");

/** How this machine can run a child with real CAP_SETGID and mapped secondary uids/gids. */
const asRoot: string[] | undefined =
  process.platform !== "linux"
    ? undefined
    : process.getuid?.() === 0
      ? []
      : Bun.spawnSync(["unshare", "-U", "--map-root-user", "--map-auto", "true"]).exitCode === 0
        ? ["unshare", "-U", "--map-root-user", "--map-auto"]
        : process.env.GITHUB_ACTIONS && Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0
          ? ["sudo", "-n"]
          : undefined;

const unshareBasic = process.platform === "linux" && Bun.spawnSync(["unshare", "-Ur", "true"]).exitCode === 0;

async function runChild(mode: "thread" | "stress" | "groups") {
  const child = Bun.spawn([...asRoot!, process.execPath, CHILD, mode], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code, signal: child.signalCode };
}

describe.skipIf(process.platform !== "linux")("User per-thread credentials", () => {
  test.skipIf(process.getuid?.() === 0)("fails closed without CAP_SETGID", () => {
    expect(() => new User({ uid: 12_345, gid: 12_345 })).toThrow("the groups can't be changed");
  });

  test.skipIf(!unshareBasic)("fails closed in a single-uid user namespace where setgroups is denied", async () => {
    const child = Bun.spawn(
      ["unshare", "-Ur", process.execPath, "-e", `import { User } from ${JSON.stringify(join(import.meta.dir, "../src/managed/hands/user.ts"))}; new User({ uid: 0, gid: 0 });`],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(code).not.toBe(0);
    expect(err).toContain("the groups can't be changed");
  });

  test.skipIf(!asRoot)("lives on when another User starts after live threads were spawned inside as()", async () => {
    expect(await runChild("thread")).toEqual({ out: "ok\n", err: "", code: 0, signal: null });
  }, 60_000);

  test.skipIf(!asRoot)("survives repeated User starts with heavy JIT and GC inside as()", async () => {
    expect(await runChild("stress")).toEqual({ out: "ok\n", err: "", code: 0, signal: null });
  }, 60_000);

  test.skipIf(!asRoot)("drops supplementary groups for as(), restores root after, and fails closed without caps", async () => {
    expect(await runChild("groups")).toEqual({ out: "ok\n", err: "", code: 0, signal: null });
  }, 60_000);
});
