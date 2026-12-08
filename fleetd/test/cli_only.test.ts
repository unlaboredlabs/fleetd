// A computer with only the fleetd CLI, no workspace of its own. Signed out, `fleetd people` and `fleetd usage` say to
// run fleetd login, every time: `people` used to open (and so make) a workspace database in the fleetd dir, after which
// every signed-out command said "<home> has no workspace set up" with a fleetd init fix instead. No command that works
// on this machine's workspace makes one. Signed in, `fleetd people` lists the workspace's people through the sign-in.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditCommand } from "../src/cli/audit.ts";
import { hubKey } from "../src/cli/hub_key.ts";
import { signInFile, writeSignIn } from "../src/cli/login.ts";
import { pairCommand } from "../src/cli/pair.ts";
import { inviteCommand, peopleCommand } from "../src/cli/people.ts";
import { connectAs } from "../src/cli/setup/doctor.ts";
import { usageCommand } from "../src/cli/usage.ts";
import { vaultCommand } from "../src/cli/vault.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { people } from "../src/hub/people/store.ts";
import { testHub } from "./people-kit.ts";

const dirs: string[] = [];
let dir = "";
const savedHome = process.env.FLEETD_HOME;
beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fleetd-cli-only-"));
  dirs.push(dir);
  process.env.FLEETD_HOME = dir;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FLEETD_HOME;
  else process.env.FLEETD_HOME = savedHome;
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** What `fn` wrote to stderr, beside what it returned. */
async function stderrOf<T>(fn: () => T | Promise<T>): Promise<[T, string]> {
  const said: string[] = [];
  const err = spyOn(process.stderr, "write").mockImplementation((text) => {
    said.push(String(text));
    return true;
  });
  try {
    return [await fn(), said.join("")];
  } finally {
    err.mockRestore();
  }
}

test("signed out on a computer with only the CLI, people and usage say to run fleetd login, and make nothing", async () => {
  // Twice over, in both orders: the first command leaves nothing that changes what the next one says.
  for (let round = 0; round < 2; round++) {
    const [people, saidPeople] = await stderrOf(() => peopleCommand([]));
    expect(people).toEqual({ code: 4, stdout: "", stderr: "" });
    expect(saidPeople).toBe("fleetd people: Run `fleetd login` first.\n");
    const [usage, saidUsage] = await stderrOf(() => usageCommand([]));
    expect(usage).toBe(4);
    expect(saidUsage).toBe("fleetd usage: Run `fleetd login` first.\n");
    expect((await stderrOf(() => peopleCommand(["role", "p_aaaaaaaa", "admin"])))[1]).toBe("fleetd people: Run `fleetd login` first.\n");
    expect(readdirSync(dir)).toEqual([]);
  }
});

test("a command for this machine's own workspace says there is none here, and makes none", async () => {
  const hub = join(dir, "hub");
  const none = `fleetd: no workspace in ${hub}; run this on the workspace's machine\n`;
  expect(inviteCommand(["--name", "Dana"])).toEqual({ code: 1, stdout: "", stderr: none });
  expect(inviteCommand(["list"])).toEqual({ code: 1, stdout: "", stderr: none });
  expect(auditCommand([])).toEqual({ code: 1, stdout: "", stderr: none });
  expect(hubKey(["list"]).code).toBe(1);
  expect(await pairCommand(["--worker-codes"])).toEqual({ code: 1, stdout: "", stderr: none });
  expect(await pairCommand([])).toEqual({ code: 1, stdout: "", stderr: none });
  expect(await vaultCommand(["recovery-code"])).toEqual({ code: 1, stdout: "", stderr: none });
  // fleetd update and doctor reach the workspace here with the CLI's key, minted in its database: none is made for it.
  await expect(connectAs(hub, "fleetd-test")).rejects.toMatchObject({ message: `${hub} has no workspace set up` });
  expect(readdirSync(dir)).toEqual([]);
  // Signed out, people still says to sign in.
  expect((await stderrOf(() => peopleCommand([])))[1]).toBe("fleetd people: Run `fleetd login` first.\n");
});

test("signed in, people lists the workspace's people and changes a role through the sign-in, with no flags", async () => {
  const t = testHub();
  const owner = people(t.hub).ensureOwner();
  const dana = people(t.hub).create("Dana Park", "member");
  const { key, info } = t.hub.auth.keys.createKeyFor("Command line on devbox", [{ role: "admin", machines: "*" }], "human", owner.personId);
  const server = serve(t.hub, t.tools, 0);
  try {
    const url = `http://127.0.0.1:${server.port}`;
    writeSignIn({ workspace: url, name: "team", keyId: info.keyId, key, signedInAt: new Date(0).toISOString() });

    const [list, said] = await stderrOf(() => peopleCommand([]));
    expect(said).toBe("");
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(`${owner.personId}  ${owner.name}  owner\n    ${info.keyId}  Command line on devbox  last used `);
    expect(list.stdout).toContain(`${dana.personId}  Dana Park  member\n    no devices yet\n`);

    expect(await peopleCommand(["role", dana.personId, "admin"])).toEqual({ code: 0, stdout: "Dana Park is now admin.\n", stderr: "" });
    expect(people(t.hub).get(dana.personId)?.role).toBe("admin");
    // The workspace refuses what it refuses, in its own words.
    const [last, refusal] = await stderrOf(() => peopleCommand(["role", owner.personId, "member"]));
    expect(last.code).toBe(1);
    expect(refusal).toContain("only owner");

    expect(readdirSync(dir)).toEqual([signInFile().slice(dir.length + 1)]);
  } finally {
    await stop(server);
  }
});
