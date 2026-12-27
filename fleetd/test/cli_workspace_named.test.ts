// `--workspace` on the commands that work on this machine's workspace: another address is asked with this computer's
// `fleetd login` there, and the CLI's own key is used with the workspace it belongs to.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeSignIn, writeSignIn } from "../src/cli/login.ts";
import { machineSetCommand, projectCommand } from "../src/cli/project.ts";
import { isThisWorkspace } from "../src/cli/setup/doctor.ts";

const KEY = `fld_${"a".repeat(52)}`;
const SIGNED_IN = `fld_${"b".repeat(52)}`;
const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "fleetd-workspace-named-"));
const hub = join(dir, "hub");
const savedHome = process.env.FLEETD_HOME;

/** A stand-in for a workspace: keeps who asked, and lets nobody in. */
const asked = { here: [] as string[], elsewhere: [] as string[] };
const standIn = (seen: string[]) =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      seen.push(request.headers.get("authorization") ?? "");
      return new Response("no", { status: 403 });
    },
  });
const [here, elsewhere] = [standIn(asked.here), standIn(asked.elsewhere)];
const at = (server: { port?: number }) => `http://127.0.0.1:${server.port}`;

beforeAll(() => {
  process.env.FLEETD_HOME = dir;
  mkdirSync(hub, { recursive: true });
  writeFileSync(join(hub, "setup.json"), JSON.stringify({ listen: `127.0.0.1:${here.port}`, url: "https://devbox.example.com", machines: {} }));
  writeFileSync(join(hub, "cli.key"), `${KEY}\n`);
});
beforeEach(() => {
  removeSignIn();
  asked.here.length = 0;
  asked.elsewhere.length = 0;
});
afterAll(async () => {
  if (savedHome === undefined) delete process.env.FLEETD_HOME;
  else process.env.FLEETD_HOME = savedHome;
  await Promise.all([here.stop(true), elsewhere.stop(true)]);
  rmSync(dir, { recursive: true, force: true });
});

/** The exit code, and what was said on either stream. */
async function run(command: () => Promise<number>): Promise<{ code: number; said: string }> {
  let said = "";
  const spies = [process.stdout, process.stderr].map((stream) => spyOn(stream, "write").mockImplementation((text) => ((said += String(text)), true)));
  try {
    return { code: await command(), said };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const commands: [string, (workspace: string) => Promise<number>][] = [
  ["machine set", (workspace) => machineSetCommand(["devbox", "--max-agents", "3", "--workspace", workspace])],
  ["project list", (workspace) => projectCommand(["list", "--workspace", workspace])],
  ["project set --fleet-cap", (workspace) => projectCommand(["set", "--fleet-cap", "3", "--workspace", workspace])],
];

for (const [name, command] of commands) {
  test(`${name} asks the workspace on this machine with the CLI's own key`, async () => {
    await run(() => command(at(here)));
    expect(new Set(asked.here)).toEqual(new Set([`Bearer ${KEY}`]));
  });

  test(`${name} asks another workspace with the sign-in there, and without one says to sign in`, async () => {
    const { code, said } = await run(() => command(at(elsewhere)));
    expect(code).toBe(4);
    expect(said).toContain(`this computer isn't signed in to ${at(elsewhere)}`);
    expect(said).toContain(`fleetd login ${at(elsewhere)}`);
    expect(asked.elsewhere).toEqual([]);

    writeSignIn({ workspace: at(elsewhere), name: "team", keyId: "key_1", key: SIGNED_IN, signedInAt: new Date(0).toISOString() });
    await run(() => command(at(elsewhere)));
    expect(new Set(asked.elsewhere)).toEqual(new Set([`Bearer ${SIGNED_IN}`]));
    expect(asked.here).toEqual([]);
  });
}

test("this machine's workspace is known by where it listens and by the address devices use", () => {
  for (const same of [at(here), `127.0.0.1:${here.port}`, `localhost:${here.port}/`, "https://devbox.example.com/", "devbox.example.com"]) expect(isThisWorkspace(hub, same), same).toBe(true);
  for (const other of [at(elsewhere), "http://devbox.example.com", `https://127.0.0.1:${here.port}`, `http://10.0.0.1:${here.port}`, `${at(here)}/other`, "not an address:"]) expect(isThisWorkspace(hub, other), other).toBe(false);
});
