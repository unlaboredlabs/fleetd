// `--workspace` on the commands that work on this machine's workspace: another address is asked with this computer's
// `fleetd login` there, and the CLI's own key is used with the workspace it belongs to.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeSignIn, writeSignIn } from "../src/cli/login.ts";
import { machineSetCommand, projectCommand } from "../src/cli/project.ts";
import { localHubUrls } from "../src/cli/pair.ts";
import { isThisWorkspace } from "../src/cli/setup/doctor.ts";
import { hubUrlsAt } from "../src/hub/pair/urls.ts";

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

const setUp = (listen: string, url: string) => writeFileSync(join(hub, "setup.json"), JSON.stringify({ listen, url, machines: {} }));

beforeAll(() => {
  process.env.FLEETD_HOME = dir;
  mkdirSync(hub, { recursive: true });
  writeFileSync(join(hub, "cli.key"), `${KEY}\n`);
});
beforeEach(() => {
  removeSignIn();
  setUp(`127.0.0.1:${here.port}`, "https://devbox.example.com");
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

test("each way to type this machine's workspace asks it where it listens, with the CLI's own key", async () => {
  for (const typed of [`127.0.0.1:${here.port}`, `localhost:${here.port}/`, "devbox.example.com", "https://devbox.example.com/"]) {
    asked.here.length = 0;
    await run(() => machineSetCommand(["devbox", "--max-agents", "3", "--workspace", typed]));
    expect(new Set(asked.here), typed).toEqual(new Set([`Bearer ${KEY}`]));
  }
});

test("a workspace that listens on a port alone is known, and another one can be named beside it", async () => {
  for (const listen of [`:${here.port}`, `${here.port}`]) {
    setUp(listen, `http://${listen}`);
    asked.here.length = asked.elsewhere.length = 0;
    await run(() => machineSetCommand(["devbox", "--max-agents", "3", "--workspace", at(here)]));
    expect(new Set(asked.here), listen).toEqual(new Set([`Bearer ${KEY}`]));

    asked.here.length = 0;
    writeSignIn({ workspace: at(elsewhere), name: "team", keyId: "key_1", key: SIGNED_IN, signedInAt: new Date(0).toISOString() });
    await run(() => machineSetCommand(["devbox", "--max-agents", "3", "--workspace", at(elsewhere)]));
    expect(new Set(asked.elsewhere), listen).toEqual(new Set([`Bearer ${SIGNED_IN}`]));
    expect(asked.here, listen).toEqual([]);
  }
});

const known = async (typed: string[]) => Object.fromEntries(await Promise.all(typed.map(async (one) => [one, await isThisWorkspace(hub, one)])));
const all = (typed: string[], is: boolean) => Object.fromEntries(typed.map((one) => [one, is]));

test("this machine's workspace is known by where it listens and by the address devices use", async () => {
  const same = [at(here), `127.0.0.1:${here.port}`, `localhost:${here.port}/`, "https://devbox.example.com/", "devbox.example.com"];
  expect(await known(same)).toEqual(all(same, true));
  const other = [at(elsewhere), "http://devbox.example.com", `https://127.0.0.1:${here.port}`, `http://10.0.0.1:${here.port}`, `${at(here)}/other`, "not an address:"];
  expect(await known(other)).toEqual(all(other, false));
});

test("127.0.0.1 and [::1] at one port can be two workspaces", async () => {
  for (const [listen, others] of [["127.0.0.1:4790", ["http://[::1]:4790"]], ["0.0.0.0:4790", ["http://[::1]:4790"]], ["[::1]:4790", ["http://127.0.0.1:4790", "http://localhost:4790"]]] as const) {
    setUp(listen, `http://${listen}`);
    expect(await known([`http://${listen}`, ...others])).toEqual({ [`http://${listen}`]: true, ...all([...others], false) });
  }
  // Not signed in there: nothing is sent to either.
  setUp(`127.0.0.1:${here.port}`, at(here));
  const { code, said } = await run(() => machineSetCommand(["devbox", "--max-agents", "3", "--workspace", `http://[::1]:${here.port}`]));
  expect([code, asked.here]).toEqual([4, []]);
  expect(said).toContain("or leave out --workspace for the workspace on this machine");
});

test("the URL a workspace was set up with is its own, whatever its host and port", async () => {
  for (const url of [`http://[::1]:${here.port}`, "http://127.0.0.1:9", "https://devbox.example.com:8443"]) {
    setUp(`localhost:${here.port}`, url);
    expect(await known([url, `localhost:${here.port}`, at(here)]), url).toEqual(all([url, `localhost:${here.port}`, at(here)], true));
  }
});

test("a sign-in at the very address typed goes first, this machine's own included", async () => {
  const typed = `http://localhost:${here.port}`;
  const second = Bun.serve({ port: here.port, hostname: "::1", fetch: (request) => (asked.elsewhere.push(request.headers.get("authorization") ?? ""), new Response("no", { status: 403 })) });
  try {
    writeSignIn({ workspace: typed, name: "team", keyId: "key_1", key: SIGNED_IN, signedInAt: new Date(0).toISOString() });
    for (const listen of [`127.0.0.1:${here.port}`, `localhost:${here.port}`]) {
      setUp(listen, typed);
      asked.here.length = asked.elsewhere.length = 0;
      await run(() => machineSetCommand(["devbox", "--max-agents", "3", "--workspace", typed]));
      // Whichever of the two answers there gets that key alone.
      expect(new Set([...asked.here, ...asked.elsewhere]), listen).toEqual(new Set([`Bearer ${SIGNED_IN}`]));
    }
  } finally {
    await second.stop(true);
  }
});

test("a workspace that listens everywhere is known by each address fleetd pair gives a device", async () => {
  setUp("0.0.0.0:4790", "http://0.0.0.0:4790");
  const given = [...localHubUrls(hub), ...(await hubUrlsAt({ config: { home: hub, listen: undefined } }))];
  expect(await known([...given, "localhost:4790"])).toEqual(all([...given, "localhost:4790"], true));
  expect(await isThisWorkspace(hub, "http://192.0.2.9:4790")).toBe(false);
});
