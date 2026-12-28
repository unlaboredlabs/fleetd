// What keeps a workspace's connected tools working starts with an import, as a save and a sign-in start it otherwise:
// the job that brings values kept in the vault to the machines, and each sign-in's own, which renews it. They are
// queued with the row that opens the workspace, once however often it is loaded, and none for a workspace without such
// tools; an undone move's renewals ask the service nothing, and an answer that comes back for a sign-in another load
// has replaced meanwhile touches nothing. The hubs are fleetd's own code on throwaway homes
// (./kit.ts), the sign-in service the loopback stand-in of ../mcp_servers.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { McpServer } from "fleetd/contracts";
import { publicKeyOf, seal } from "../../../fleetd/src/shared/sealed_box.ts";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { startJobs } from "../../src/mcp_servers/jobs.ts";
import { getRow, JOB, renewDue, renewJob } from "../../src/mcp_servers/sign_in.ts";
import { get as serverGet } from "../../src/mcp_servers/store.ts";
import { VAULT_JOB } from "../../src/mcp_servers/vault_sync.ts";
import { importsUnderWay } from "../../src/transfer/work.ts";
import { BASE_DOMAIN, envPatch, jobsUntil, noExtraBot, personKey, startOne, stopCluster, team, waitUntil } from "../harness.ts";
import { signInService, type SignInService } from "../mcp_servers/sign_in_standin.ts";
import { exportOf, fillHub, loadOrCreateBoxKey, M, open, PASS, place, type Place } from "./kit.ts";

const files = place();
const restore = envPatch({ OBJECTS_DIR: join(files.dir, "files") });
const places: Place[] = [files];
let cluster: Awaited<ReturnType<typeof startOne>>;
let oauth: SignInService;
beforeAll(async () => {
  cluster = await startOne();
  fetchSeam(cluster.one.service).allow = (address) => address === "127.0.0.1";
  oauth = signInService();
});
afterAll(async () => {
  oauth?.stop();
  await stopCluster(cluster?.db, cluster?.one);
  restore();
  for (const p of places) p.done();
});

const GLOBAL = { kind: "global" } as const;
type Sql = { query(text: string): { run(...values: unknown[]): unknown } };
type Fill = (db: Sql, sealed: (value: string) => Uint8Array, vaultItem: string) => void;

/** A sign-in of the workspace's to the stand-in, as a hub keeps one that is due: its tokens sealed to the hub's own key. */
const signedIn = (db: Sql, sealed: (value: string) => Uint8Array, name: string, refresh: string) => {
  const client = { resource: `${oauth.url}/mcp`, issuer: oauth.url, authorizationEndpoint: `${oauth.url}/authorize`, tokenEndpoint: `${oauth.url}/token`, clientId: "fleetd-client", registered: true, redirectUri: "http://127.0.0.1/oauth/mcp" };
  const server = { scope: GLOBAL, name, enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: `${oauth.url}/mcp` }, env: [], headers: [], oauth: { status: "connected", issuer: oauth.url, signingIn: false }, updatedAt: "2026-10-17T10:00:00.000Z" };
  db.query("INSERT INTO mcp_servers (machine_id, project_id, name, data) VALUES ('', '', ?, ?)").run(name, JSON.stringify(server));
  db.query("INSERT INTO mcp_oauth (machine_id, project_id, name, data, state, sealed_access, sealed_refresh) VALUES ('', '', ?, ?, NULL, ?, ?)").run(
    name,
    JSON.stringify({ client, expiresMs: Date.now() - 1000, lifetimeMs: 3_600_000, pushed: true }),
    sealed(`access of ${name}`),
    sealed(refresh),
  );
};

/** A server whose header comes from an item of the vault. */
const fromVault: Fill = (db, _sealed, itemId) => {
  const server = { scope: GLOBAL, name: "notes", enabled: true, roles: { lead: true, writers: true, reviewers: true }, transport: { type: "http", url: "https://notes.example/mcp" }, env: [], headers: [{ kind: "vault", name: "Authorization", itemId, label: "Shop", sealedOn: [] }], updatedAt: "2026-10-17T10:00:00.000Z" };
  db.query("INSERT INTO mcp_servers (machine_id, project_id, name, data) VALUES ('', '', 'notes', ?)").run(JSON.stringify(server));
};

/** A hub's export with its secrets, the hub filled as the kit fills one and then by `fill`. */
async function exported(fill: Fill): Promise<Place> {
  const p = place();
  places.push(p);
  const source = await open(p);
  try {
    const { login } = await fillHub(p, source);
    const boxPub = publicKeyOf(loadOrCreateBoxKey(p.home));
    fill(source.hub.db.conn, (value) => seal(boxPub, Buffer.from(value)), login.item.itemId);
  } finally {
    source.close();
  }
  await exportOf(p);
  return p;
}

type Team = { id: string; request(path: string, method?: string, body?: string | Blob, more?: Record<string, string>): Promise<Response> };
async function newTeam(name: string): Promise<Team> {
  const id = await team(cluster.db, name);
  await noExtraBot(cluster.db, id);
  const owner = await personKey(cluster.db, id, "Ada", "P-ada");
  const headers = { host: `${name}.${BASE_DOMAIN}`, authorization: `Bearer ${owner}` };
  return { id, request: (path, method = "GET", body, more = {}) => fetch(`http://127.0.0.1:${cluster.one.httpPort}/transfer/v1/${path}`, { method, headers: { ...headers, ...more }, body }) };
}

/** Loads the export at `p` into `t` with its secrets, to its end: the run's id. */
async function load(t: Team, p: Place): Promise<string> {
  const { db, one } = cluster;
  const begun = await t.request("imports", "POST");
  expect(begun.status).toBe(201);
  const { runId, pieceBytes } = (await begun.json()) as { runId: string; pieceBytes: number };
  const file = Bun.file(p.file);
  for (let n = 0; n * pieceBytes < file.size; n++) expect((await t.request(`imports/${runId}/${n + 1}`, "PUT", file.slice(n * pieceBytes, (n + 1) * pieceBytes))).status).toBe(200);
  // The team's turn at the passphrase now, not ten seconds after its last (src/transfer/runs.ts `kdfTurn`).
  await db.admin`delete from leases where team_id = ${t.id} and name = 'transfer.kdf'`;
  expect((await t.request(`imports/${runId}/start`, "POST", undefined, { "fleetd-export-passphrase": PASS })).status).toBe(202);
  await waitUntil(async () => {
    await one.jobs();
    const [run] = await db.admin`select state from transfer_runs where run_id = ${runId}`;
    return ["done", "failed"].includes(run?.state) && !importsUnderWay(one.service).length;
  }, "the import to finish", { tries: 2000 });
  expect(await (await t.request(`runs/${runId}`)).json()).toMatchObject({ state: "done" });
  return runId;
}

/** The tools' jobs `t` has queued, as `<kind> <what it is for>`. */
const jobsOf = async (t: Team) =>
  (await cluster.db.admin<{ kind: string; data: { machineId?: string; projectId?: string; name?: string } }[]>`select kind, data from jobs where team_id = ${t.id} and kind in (${JOB}, ${VAULT_JOB})`)
    .map(({ kind, data }) => (kind === VAULT_JOB ? kind : `${kind} ${data.machineId}/${data.projectId}/${data.name}`))
    .sort();
const dueNow = (t: Team) => cluster.db.admin`update jobs set due_at = now() where team_id = ${t.id} and kind in (${JOB}, ${VAULT_JOB})`;
const server = (t: Team, name: string) => cluster.one.service.db.transaction(t.id, (tx) => serverGet(tx, GLOBAL, name)) as Promise<McpServer | undefined>;
const signIn = (t: Team, name: string) => cluster.one.service.db.transaction(t.id, (tx) => getRow(tx, GLOBAL, name));

test("a loaded workspace's tools get their jobs as it opens, each once however often it is loaded, and an undone move renews nothing", async () => {
  const { db, one } = cluster;
  const hub = await exported((sql, sealed, item) => {
    fromVault(sql, sealed, item);
    oauth.good.add("ref-tracker");
    signedIn(sql, sealed, "tracker", "ref-tracker");
  });
  const t = await newTeam("tools");
  const first = await load(t, hub);
  // The kit's own sign-in of a bot's, the workspace's to the stand-in, and one job for every value from the vault.
  const queued = [`${JOB} //tracker`, `${JOB} ${M}/p1/linear`, VAULT_JOB];
  expect(await jobsOf(t)).toEqual(queued);
  // Asked again, as the load of a move already in place may: nothing is queued twice.
  await one.service.db.transaction(t.id, (tx) => startJobs(tx));
  expect(await jobsOf(t)).toEqual(queued);

  // Undone before any job ran: the workspace is closed, so none runs, however due.
  const before = oauth.refreshes;
  expect((await t.request(`imports/${first}/undo`, "POST")).status).toBe(204);
  await dueNow(t);
  for (let round = 0; round < 3; round++) await one.jobs();
  expect(await jobsOf(t)).toEqual(queued);
  // One already taken when the workspace closed finds no sign-in, and asks the service nothing.
  await one.service.db.transaction(t.id, (tx) => renewJob(tx, one.service, t.id, { machineId: "", projectId: "", name: "tracker" }));
  await renewDue(one.service, t.id, GLOBAL, "tracker");
  expect(oauth.refreshes).toBe(before);
  expect([...oauth.good]).toContain("ref-tracker");

  // The same move goes in again: still one job each, and now they run.
  await load(t, hub);
  expect(await jobsOf(t)).toEqual(queued);
  await dueNow(t);
  await jobsUntil(db, one, [JOB]);
  await waitUntil(() => oauth.refreshes === before + 1, "the sign-in's renewal");
  await waitUntil(async () => ((await signIn(t, "tracker"))?.record.expiresMs ?? 0) > Date.now(), "the renewed sign-in to be kept");
  expect([...oauth.good]).not.toContain("ref-tracker");
  expect((await server(t, "tracker"))?.oauth).toMatchObject({ status: "connected" });
});

test("a workspace that brings no tool of the kind gets neither job", async () => {
  const hub = await exported((sql) => void sql.query("DELETE FROM mcp_oauth").run());
  const t = await newTeam("plain");
  await load(t, hub);
  expect(await jobsOf(t)).toEqual([]);
});

test("a sign-in the service has ended, as when the workspace the file came from renewed it since, reads signed out by name", async () => {
  const { db, one } = cluster;
  // The file's refresh token is no longer good: the old workspace ran on and has used it.
  const hub = await exported((sql, sealed) => signedIn(sql, sealed, "tracker", "ref-used-elsewhere"));
  const t = await newTeam("late");
  await load(t, hub);
  expect((await server(t, "tracker"))?.oauth).toMatchObject({ status: "connected" });
  await dueNow(t);
  await jobsUntil(db, one, [JOB]);
  await waitUntil(async () => (await server(t, "tracker"))?.oauth?.status === "signed_out", "the sign-in to read as ended");
  expect((await server(t, "tracker"))?.oauth).toMatchObject({ status: "signed_out", problem: "`127.0.0.1` ended the sign-in (refresh token reused), so you need to sign in again." });
  const row = await signIn(t, "tracker");
  expect([row?.access, row?.refresh]).toEqual([undefined, undefined]);
});

/** The team's "tracker" renewed while the service holds its answer: what ends the hold, and the renewal's own end. */
async function renewalHeld(t: Team): Promise<{ answer: () => void; ended: Promise<void> }> {
  const asked = oauth.refreshes;
  let answer!: () => void;
  const gate = new Promise<void>((r) => (answer = r));
  oauth.hold = () => gate;
  const ended = renewDue(cluster.one.service, t.id, GLOBAL, "tracker");
  await waitUntil(() => oauth.refreshes === asked + 1, "the renewal to reach the service");
  return { answer, ended };
}

/** The sign-in's tokens as the team keeps them, sealed. */
const tokens = async (t: Team) => {
  const row = await signIn(t, "tracker");
  return [row?.access, row?.refresh];
};

test("a refusal that arrives after an Undo and a second load leaves the sign-in loaded in its place alone", async () => {
  const first = await exported((sql, sealed) => signedIn(sql, sealed, "tracker", "ref-ended"));
  oauth.good.add("ref-second");
  const second = await exported((sql, sealed) => signedIn(sql, sealed, "tracker", "ref-second"));
  const t = await newTeam("refused-late");
  const run = await load(t, first);
  const held = await renewalHeld(t);
  expect((await t.request(`imports/${run}/undo`, "POST")).status).toBe(204);
  await load(t, second);
  const loaded = await tokens(t);
  expect(loaded).not.toContain(undefined);
  // The service refuses the first load's token only now.
  held.answer();
  await held.ended;
  expect((await server(t, "tracker"))?.oauth).toMatchObject({ status: "connected" });
  expect(await tokens(t)).toEqual(loaded);
  expect([...oauth.good]).toContain("ref-second");
});

test("new tokens that arrive after an Undo and a second load aren't kept over the sign-in loaded in its place", async () => {
  oauth.good.add("ref-one").add("ref-two");
  const first = await exported((sql, sealed) => signedIn(sql, sealed, "tracker", "ref-one"));
  const second = await exported((sql, sealed) => signedIn(sql, sealed, "tracker", "ref-two"));
  const t = await newTeam("renewed-late");
  const run = await load(t, first);
  const held = await renewalHeld(t);
  expect((await t.request(`imports/${run}/undo`, "POST")).status).toBe(204);
  await load(t, second);
  const loaded = await tokens(t);
  expect(loaded).not.toContain(undefined);
  // The service answers the first load's renewal only now, with tokens of that sign-in.
  held.answer();
  await held.ended;
  expect([...oauth.good]).not.toContain("ref-one");
  expect(await tokens(t)).toEqual(loaded);
  expect((await server(t, "tracker"))?.oauth).toMatchObject({ status: "connected" });
  // The second load's own renewal still goes through, with the token it brought.
  const asked = oauth.refreshes;
  await renewDue(cluster.one.service, t.id, GLOBAL, "tracker");
  expect(oauth.refreshes).toBe(asked + 1);
  expect([...oauth.good]).not.toContain("ref-two");
  expect((await server(t, "tracker"))?.oauth).toMatchObject({ status: "connected" });
  expect((await signIn(t, "tracker"))?.record.expiresMs ?? 0).toBeGreaterThan(Date.now());
});
