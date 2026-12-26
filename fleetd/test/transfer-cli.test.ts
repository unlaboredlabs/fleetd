// `fleetd export` and `fleetd import` as a person runs them (cli/transfer.ts), on throwaway hubs: where the passphrase
// comes from, what each prints, and the exit code a script reads for each refusal. Nothing prints the passphrase.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerCommand } from "../src/cli/pair.ts";
import { exportCommand, importCommand, PASSPHRASE_ENV } from "../src/cli/transfer.ts";
import { people } from "../src/hub/people/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import { loadOrCreateBoxKey, publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import type { ProjectRef, ProjectSummary } from "../src/shared/contracts.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { TransferError } from "../src/hub/transfer/format.ts";
import { checkExport, joinsAgain } from "../src/hub/transfer/import.ts";
import { KDF_N } from "../src/hub/transfer/seal.ts";
import { AT, exportOf, open, type Opened, PASS, place, type Place, rewritten, stateOf } from "./transfer-kit.ts";

const M = "devbox";
const PROJECT: ProjectRef = { machineId: M, projectId: "p1" };
const ISO = new Date(AT).toISOString();
const SECRET = "canary-password-Qq11";

const places: Place[] = [];
const opened: Opened[] = [];
const newPlace = () => {
  const p = place();
  places.push(p);
  return p;
};
const start = async (p: Place) => {
  const k = await open(p);
  opened.push(k);
  return k;
};
/** A hub that was set up and started once, stopped as import wants it. */
async function fresh(): Promise<Place> {
  const p = newPlace();
  (await open(p)).close();
  return p;
}
afterEach(() => {
  delete process.env[PASSPHRASE_ENV];
  for (const k of opened.splice(0)) k.close();
  for (const p of places.splice(0)) p.done();
});

/** A running hub with a machine, a project, a second person, a decision and a login in its vault. */
async function source() {
  const p = newPlace();
  const k = await start(p);
  const me = k.device().caller;
  const bo = people(k.hub).create("Bo", "admin");
  store(k.hub).machineUpsert({ machineId: M, name: "Dev box", nodeVersion: "1", status: "online", lastSeenAt: ISO } as never, "node-pub-key");
  store(k.hub).projectsUpsertMany(M, [
    { ...PROJECT, title: "Shop", workspaceRoot: "/srv/shop", lastActivityAt: ISO, threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
  ]);
  await k.call(me, "decisions_record", { key: "db.engine", scope: { kind: "project", projectRef: PROJECT }, value: "Postgres for orders" });
  const sealed = Buffer.from(seal(publicKeyOf(loadOrCreateBoxKey(p.home)), Buffer.from(JSON.stringify({ username: "ada", password: SECRET })))).toString("base64");
  const login = await k.call<{ item: { itemId: string } }>(me, "vault_save", { kind: "login", label: "Shop", sites: ["shop.example"], sealed });
  return { p, k, bo, login };
}

/** `source`, exported with its secrets under PASS, at the kit's low scrypt cost: the import tests read only what
 * `fleetd import` does with a file, and each full-cost scrypt (128 MiB) took seconds on a loaded machine. A real
 * `fleetd export` is the export test's. */
async function exported() {
  const from = await source();
  await exportOf(from.p);
  return from;
}

describe("fleetd export, then fleetd import", () => {

  test("export refuses before it writes: a file that is there, a short passphrase, no workspace", async () => {
    const { p: from } = await source();
    writeFileSync(from.file, "mine");
    process.env[PASSPHRASE_ENV] = PASS;
    expect(await exportCommand(["--home", from.home, "--out", from.file])).toMatchObject({ code: 1, stderr: `fleetd: ${from.file} is already there: name another file with --out.\n` });
    const out = join(from.dir, "export-2.tar");
    process.env[PASSPHRASE_ENV] = "too short";
    expect(await exportCommand(["--home", from.home, "--out", out])).toMatchObject({ code: 1, stderr: "fleetd: The passphrase is 12 characters or more.\n" });
    expect(await exportCommand(["--home", from.home, "--out", out, "--passphrase-file", join(from.dir, "nowhere")])).toMatchObject({ code: 1 });
    expect(await exportCommand(["--home", join(from.dir, "nowhere"), "--out", out])).toMatchObject({ code: 1, stderr: `fleetd: There is no workspace at ${join(from.dir, "nowhere")}.\n` });
    expect((await exportCommand(["--home", from.home, "--passphrase", PASS])).code).toBe(2);
    expect(existsSync(out) || existsSync(`${out}.part`)).toBe(false);
    // With all it needs, it writes the export, at the passphrase's full cost, and never prints the passphrase.
    process.env[PASSPHRASE_ENV] = PASS;
    const done = await exportCommand(["--home", from.home, "--out", out]);
    expect(done).toMatchObject({ code: 0, stderr: "" });
    expect(done.stdout).toStartWith(`Exported the workspace at ${from.home} to ${out} (`);
    expect(done.stdout).not.toContain(PASS);
    expect((await checkExport(out)).header.secrets?.kdf).toMatchObject({ alg: "scrypt", N: KDF_N });
    expect(existsSync(`${out}.part`)).toBe(false);
  });

  test("import refuses with the exit code a script reads, and changes nothing", async () => {
    const { p: from } = await exported();
    const to = await fresh();
    const before = stateOf(to);
    const run = (...argv: string[]) => importCommand([...argv, "--home", to.home]);

    expect((await run()).code).toBe(2);
    expect((await run(from.file, from.file)).code).toBe(2);
    expect(await run(join(from.dir, "nowhere.tar"))).toMatchObject({ code: 1 });
    const text = join(from.dir, "export-notes.txt");
    writeFileSync(text, "not an export\n");
    expect(await run(text)).toMatchObject({ code: 1, stderr: "fleetd: That file isn't a fleetd export.\n" });

    process.env[PASSPHRASE_ENV] = "not the passphrase";
    const wrong = await run(from.file);
    expect(wrong).toMatchObject({ code: 1, stdout: "" });
    expect(wrong.stderr).toStartWith("fleetd: That isn't the passphrase this export was written with. Nothing was changed");
    process.env[PASSPHRASE_ENV] = PASS;

    const newer = join(from.dir, "export-newer.tar");
    await rewritten(from.file, newer, { header: (h) => void (h.version = 2) });
    const refused = await run(newer);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toEndWith("Update fleetd (fleetd update), then import it again.\n");

    // A hub that has data: the one the export came from.
    const used = await importCommand([from.file, "--home", from.home]);
    expect(used.code).toBe(3);
    expect(used.stderr).toStartWith("fleetd: This workspace already has data");

    expect(stateOf(to)).toEqual(before);
  });

  test("a machine comes in as one to join again, whatever its row said; the file's agents' Mac is named with the join that makes its code", async () => {
    const from = await source();
    const machines = store(from.k.hub);
    const key = Buffer.from(publicKeyOf(loadOrCreateBoxKey(from.p.home))).toString("base64");
    machines.machineUpsert({ machineId: M, name: "Dev box", nodeVersion: "1", status: "online", lastSeenAt: ISO, tags: ["gpu"], runner: true, claudeLogin: { loggedIn: true } } as never, "node-pub-key");
    machines.machineUpsert({ machineId: "studio", name: "Studio", nodeVersion: "2", status: "online", lastSeenAt: ISO, agentsMac: true, boxPubKey: key } as never, "mac-pub-key");
    await exportOf(from.p);
    const to = await fresh();
    process.env[PASSPHRASE_ENV] = PASS;
    const done = await importCommand([from.p.file, "--home", to.home]);
    expect(done.code, done.stderr).toBe(0);
    const lines = done.stdout.split("\n").filter((l) => l.includes("fleetd pair --worker"));
    expect(lines).toEqual(["    fleetd pair --worker devbox    # Dev box", "    fleetd pair --worker studio --mac    # Studio"]);

    // Each row: its id and name, offline, with no key and nothing else its row said. The bot keeps its machine.
    const read = () => {
      const db = HubDb.openReadonly(to.home);
      try {
        return {
          machines: db.all<{ data: string }>("SELECT data FROM machines ORDER BY machine_id").map((m) => JSON.parse(m.data)),
          keys: db.all("SELECT * FROM node_keys"),
          codes: db.all("SELECT machine_id, mac FROM enroll_tokens ORDER BY machine_id"),
          bots: db.all<{ machine_id: string }>("SELECT machine_id FROM projects").map((x) => x.machine_id),
        };
      } finally {
        db.close();
      }
    };
    expect(read()).toEqual({
      machines: [
        { machineId: M, name: "Dev box", status: "offline", lastSeenAt: ISO, nodeVersion: "1" },
        { machineId: "studio", name: "Studio", status: "offline", lastSeenAt: ISO, nodeVersion: "2" },
      ],
      keys: [],
      codes: [],
      bots: [M],
    });
    // The line the import names for the Mac makes a code for the agents' Mac; the other machine's is an ordinary one.
    const forMac = (text: string) => / --mac( |\n)/.test(text);
    expect([forMac(workerCommand(to.home, "studio", true)), forMac(workerCommand(to.home, M))]).toEqual([true, false]);
    expect(read().codes).toEqual([{ machine_id: M, mac: 0 }, { machine_id: "studio", mac: 1 }]);

    // A row that says more, or less, than an export writes.
    expect(JSON.parse(joinsAgain("m1", JSON.stringify({ machineId: "other", name: 7, status: "online", boxPubKey: key, agentsMac: true, runner: true })))).toEqual({
      machineId: "m1", name: "m1", status: "offline", lastSeenAt: new Date(0).toISOString(), nodeVersion: "",
    });
    expect(() => joinsAgain("m1", "{")).toThrow(TransferError);
  });

  test("import waits for the workspace to be stopped: one that has the database open is refused", async () => {
    const { p: from } = await exported();
    const to = await fresh();
    const before = stateOf(to);
    // Another process with the hub's database open, as a running hub has it.
    const holder = Bun.spawn(
      [process.execPath, "-e", 'require("node:fs").openSync(process.argv[1], "r"); process.stdout.write("open\\n"); process.stdin.resume();', join(to.home, "hub.sqlite")],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    );
    try {
      await holder.stdout.getReader().read();
      process.env[PASSPHRASE_ENV] = PASS;
      const refused = await importCommand([from.file, "--home", to.home]);
      expect(refused.code).toBe(3);
      expect(refused.stderr).toStartWith(`fleetd: A workspace is running on ${to.home}. Stop it`);
      expect(refused.stderr).toEndWith("Nothing was changed.\n");
    } finally {
      holder.kill();
      await holder.exited;
    }
    expect(stateOf(to)).toEqual(before);
  });
});
