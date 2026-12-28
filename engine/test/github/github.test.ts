// The GitHub area through `/mcp` of two instances, against a stand-in GitHub on a loopback port: every call goes to
// the next instance in turn, so what one wrote the other reads, and nothing can sit in an instance's memory but the
// installation tokens it may lose. fleetd's one App is the service's (the stand-in's); two teams, each with its own
// installations, never see each other's. Installing it is test/github/install.test.ts.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GithubAppGetOutput, GithubAppTestOutput, GithubConnectOutput, GithubDisconnectOutput } from "fleetd/contracts";
import { openSealed, publicKeyOf } from "fleetd/shared/sealed_box_core";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionCall } from "fleetd/shared/sessions";
import { GIT_TOKEN_ENV, withGithubTokens } from "../../node_modules/fleetd/fleetd/src/node/repos/github.ts";
import { type Deps, installationToken, reaches } from "../../src/github/app.ts";
import { cut } from "../../src/github/handed.ts";
import { appFrom, githubArea } from "../../src/github/area.ts";
import { Github } from "../../src/github/client.ts";
import { forRepo } from "../../src/github/index.ts";
import { forgetPerson } from "../../src/github/people.ts";
import { removePerson } from "../../src/people/store.ts";
import { repoClone } from "../../src/projects/discover.ts";
import { githubApp, LINKED, type Seams, STAND_INS } from "../../src/projects/seams.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, mcpClient, type TestDb, team, stopWith } from "../harness.ts";
import { bound, type StandIn, standIn, githubPerson } from "./standin.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const instant = async () => {};

/** The vault's own sealing under the team's key: the harness gives the instances a master key. */
const sealing: Sealing = { seal, open };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let gh: StandIn;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
/** Team a: an owner's device, a member's device, an agent; team b: its owner's device. */
let owner: Client;
let member: Client;
let agent: Client;
let other: Client;

/** A person of the team and a key of theirs, as the people area keeps them. */
const person = async (teamId: string, teamName: string, personId: string, name: string, role: "owner" | "admin" | "member"): Promise<Client> => (await githubPerson(db, [one.httpPort, two.httpPort], teamId, teamName, personId, { name, role, createdMs: now })).client;

beforeAll(async () => {
  db = await database();
  gh = standIn();
  const areas = [githubArea({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: instant, app: gh.app })];
  [a, b] = [await team(db, "a"), await team(db, "b")];
  one = await instance(db, "one", { clock, areas });
  two = await instance(db, "two", { clock, areas });
  owner = await person(a, "a", "P1", "Ada", "owner");
  member = await person(a, "a", "P2", "Bo", "member");
  other = await person(b, "b", "P1", "Cy", "owner");
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind)
    values (${a}, 'K-agent', ${new Bun.CryptoHasher("sha256").update(secret).digest("hex")}, ${secret.slice(0, 8)}, 'agent', ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'agent')`;
  agent = await mcpClient([one.httpPort, two.httpPort], "a", secret);
});
afterAll(() => stopWith(() => gh.stop(), db, one, two));
beforeEach(() => {
  gh.failNext = [];
});

const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";

/** Where the stand-in saw `token`: the paths it was sent to, in a header or a body. */
const sentTo = (token: string) => gh.asked.filter((r) => r.authorization?.includes(token) || r.body.includes(token)).map((r) => `${r.method} ${r.path}`);

test("the App is fleetd's, the same for every team, with no key or secret in any answer and no tool to make one", async () => {
  const got = await owner.call<GithubAppGetOutput>("github_app_get");
  expect(got.app).toEqual({
    appId: 4242,
    slug: "fleetd-dev",
    name: "fleetd's GitHub App",
    clientId: "Iv1.standin",
    owner: "fleetd",
    htmlUrl: `${gh.url}/apps/fleetd-dev`,
    settingsUrl: `${gh.url}/apps/fleetd-dev`,
    createdAt: new Date(0).toISOString(),
    installations: [],
  });
  expect(got.authorizeUrl).toBe(`${gh.url}/login/oauth/authorize`);
  expect(got.people).toEqual([{ person: { personId: "P1", name: "Ada" } }, { person: { personId: "P2", name: "Bo" } }]);
  // A member sees the App, not the people.
  expect((await member.call<GithubAppGetOutput>("github_app_get")).people).toEqual([]);
  expect((await other.call<GithubAppGetOutput>("github_app_get")).app?.clientId).toBe("Iv1.standin");
  expect(JSON.stringify(got)).not.toContain(gh.app.clientSecret);
  // A hub's way to make an App of its own isn't served: it answers as a tool the service doesn't have.
  for (const tool of ["github_app_manifest", "github_app_create"]) await expect(owner.call(tool, { name: "x", redirect: "http://127.0.0.1:1/x", code: "c" })).rejects.toThrow(`Tool '${tool}' not found`);
});

test("only an owner's or admin's device tests or removes it, as the hub says", async () => {
  // A member's device holds no more than operate: the tools' admin role refuses it before the tool runs.
  for (const tool of ["github_app_test", "github_app_remove"]) expect((await member.call<Refused>(tool, {})).refused.code).toBe("forbidden");
  // An agent's key with admin everywhere is still no person's.
  for (const tool of ["github_app_test", "github_app_remove"]) {
    expect((await agent.call<Refused>(tool, {})).refused).toMatchObject({ code: "forbidden", message: "Only the workspace's owners and admins set up the workspace's GitHub App." });
  }
  expect((await agent.call<Refused>("github_connect", { code: "c", codeVerifier: VERIFIER, redirectUri: CALLBACK })).refused.message).toBe("Only a person connects their own GitHub, from one of their own devices.");
  // Nothing installed yet.
  expect((await owner.call<Refused>("github_app_test")).refused).toMatchObject({ code: "not_found", message: "fleetd's GitHub App isn't installed for this workspace yet." });
});

test("Test reads where the team's installations reach; any instance then knows it, and no other team", async () => {
  gh.installs = [
    { id: 11, account: "acme", all: false, repos: Array.from({ length: 130 }, (_, i) => `acme/r${i}`) },
    { id: 12, account: "Solo", type: "User", all: true, repos: ["Solo/one", "Solo/two"] },
    // Another team's: never read for this one.
    { id: 13, account: "globex", all: true, repos: ["globex/site"] },
  ];
  await bound(db.admin, a, { id: 11, account: "acme" });
  await bound(db.admin, a, { id: 12, account: "Solo", type: "User" });
  // A personal account's installation is its own user's, who is one of the team's people (binding it takes that).
  await db.admin`insert into github_accounts (team_id, person_id, data, sealed_access, access_expires_ms)
    values (${a}, 'P1', ${{ login: "Solo", userId: 1012, connectedAt: new Date(now).toISOString() }}, ${Buffer.from([0])}, 0)`;
  await bound(db.admin, b, { id: 13, account: "globex" });
  const tested = await owner.call<GithubAppTestOutput>("github_app_test");
  expect(tested.app.installations).toEqual([
    { installationId: 11, account: "acme", allRepositories: false, repositoryCount: 130, repositories: Array.from({ length: 100 }, (_, i) => `acme/r${i}`) },
    { installationId: 12, account: "Solo", allRepositories: true, repositoryCount: 2, repositories: [] },
  ]);
  expect(tested.app.lastTest).toEqual({ at: new Date(now).toISOString(), ok: true, said: "fleetd's GitHub App is installed on acme (130 repositories), Solo (all 2 repositories), and its tokens work." });
  expect(gh.asked.some((r) => r.path.startsWith("/app/installations/13"))).toBe(false);
  // Past the 100 an answer lists, the rows keep them all: the other instance reaches r129 too.
  for (const svc of [one.service, two.service]) {
    expect(await svc.db.transaction(a, (tx) => reaches(tx, "ACME/r129"))).toBe(true);
    expect(await svc.db.transaction(a, (tx) => reaches(tx, "solo/anything"))).toBe(true);
    expect(await svc.db.transaction(a, (tx) => reaches(tx, "acme/elsewhere"))).toBe(false);
    expect(await svc.db.transaction(a, (tx) => reaches(tx, "globex/site"))).toBe(false);
    expect(await svc.db.transaction(b, (tx) => reaches(tx, "acme/r1"))).toBe(false);
  }
  // A Test GitHub refuses says so on the App, not as an error.
  gh.failNext = [{ status: 401, body: { message: "A JSON web token could not be decoded" } }];
  const failed = await owner.call<GithubAppTestOutput>("github_app_test");
  expect(failed.app.lastTest).toMatchObject({ ok: false, said: "GitHub refused (401): A JSON web token could not be decoded." });
  // One uninstalled on GitHub meanwhile is taken off the team, and said.
  gh.installs = gh.installs.filter((i) => i.id !== 12);
  const gone = await owner.call<GithubAppTestOutput>("github_app_test");
  expect(gone.app.lastTest?.said).toEndWith("GitHub refused its installation on Solo (uninstalled there: it was taken off this workspace).");
  expect(gone.app.installations?.map((i) => i.installationId)).toEqual([11]);
  await db.admin`delete from github_accounts where team_id = ${a}`;
});

const deps = (): Deps => ({ endpoints: { api: gh.url, web: gh.url }, sealing, sleep: instant, app: gh.app });

test("linked clones carry a single-repo installation token sealed only to the destination machine", async () => {
  const teamId = await team(db, "clone");
  const install = { id: 102, account: "clones", all: false, repos: ["clones/web-private", "clones/api", "clones/refused"] };
  gh.installs.push(install);
  await bound(db.admin, teamId, install);
  const secret = randomBytes(32);
  const boxPubKey = Buffer.from(publicKeyOf(secret)).toString("base64");
  for (const machineId of ["dev", RUNNER_ID]) {
    await db.admin`insert into machines (team_id, machine_id, data) values (${teamId}, ${machineId}, ${{ machineId, boxPubKey }}::jsonb)`;
  }
  const calls: Extract<SessionCall, { op: "repo_clone" }>[] = [];
  const seams: Seams = {
    ...STAND_INS,
    github: githubApp(deps()),
    machines: {
      ...LINKED,
      request: async (_service, _team, _machine, call) => {
        if (call.op !== "repo_clone") throw new Error("expected a clone");
        calls.push(call);
        return { result: { ok: { kind: "repo_facts", exists: true, isGit: true } } };
      },
    },
  };
  const clone = async (machine: string, url: string) => {
    await repoClone({ service: one.service, team: teamId, clock, seams }, machine, "add", url, "/work/checkout");
    return calls.at(-1)!;
  };
  for (const repo of ["web-private", "api.git"]) {
    const url = `https://github.com/clones/${repo}`;
    const call = await clone("dev", url);
    expect(call.url).toBe(url);
    expect(call.token !== undefined).toBe(true);
    const sealed = Buffer.from(call.token!, "base64");
    expect(openSealed(randomBytes(32), sealed) === null).toBe(true);
    const token = new TextDecoder().decode(openSealed(secret, sealed)!);
    expect(gh.scoped.get(token)).toEqual([repo.replace(/\.git$/, "")]);
    expect(JSON.stringify(call).includes(token)).toBe(false);
    const env = withGithubTokens({} as Record<string, string>, token);
    expect(env[GIT_TOKEN_ENV] === token).toBe(true);
  }
  for (const [machine, url] of [["dev", "https://github.com/clones/missing"], ["dev", "https://elsewhere.test/clones/web-private"], [RUNNER_ID, "https://github.com/clones/web-private"]] as const) {
    expect((await clone(machine, url)).token === undefined).toBe(true);
  }
  const sent = calls.length;
  await expect(clone("no-key", "https://github.com/clones/web-private")).rejects.toThrow("relink");
  await db.admin`insert into machines (team_id, machine_id, data) values (${teamId}, 'bad-key', ${{ machineId: "bad-key", boxPubKey: Buffer.alloc(32).toString("base64") }}::jsonb)`;
  await expect(clone("bad-key", "https://github.com/clones/web-private")).rejects.toThrow("relink");
  gh.failNext = [{ status: 422, body: { message: "installation refused" } }];
  await expect(clone("dev", "https://github.com/clones/refused")).rejects.toThrow("GitHub App");
  gh.failNext = [{ status: 401 }];
  await expect(clone("dev", "https://github.com/clones/refused")).rejects.toThrow("retry");
  expect(calls).toHaveLength(sent);
});

test("a cache hit checks reach and handoff in one transaction and sees a cut on another instance", async () => {
  const teamId = await team(db, "cache-hit");
  const install = { id: 101, account: "cached", all: false, repos: ["cached/web", "cached/api"] };
  gh.installs.push(install);
  await bound(db.admin, teamId, install);
  let transactions = 0;
  const service: Instance["service"] = {
    ...one.service,
    db: {
      ...one.service.db,
      transaction(team, work) {
        transactions++;
        return one.service.db.transaction(team, work);
      },
    },
  };
  const get = (repo: string) => installationToken(deps(), service, teamId, repo);
  const web = await get("cached/web");
  const api = await get("cached/api");
  expect(web && api && web.token !== api.token).toBe(true);
  transactions = 0;
  expect((await get("cached/web"))?.token === web?.token).toBe(true);
  expect(transactions).toBe(1);
  expect(await two.service.db.transaction(teamId, (tx) => cut(tx, now, install.id))).toBe(2);
  const [nextWeb, nextApi] = await Promise.all([get("cached/web"), get("cached/api")]);
  expect(nextWeb && nextApi && nextWeb.token !== web?.token && nextApi.token !== api?.token && nextWeb.token !== nextApi.token).toBe(true);
});

test("installation tokens: read again by one instance at a time, minted per instance, never past GitHub's end", async () => {
  // The last read is over 10 minutes old: both instances ask at once, one reads the installations again.
  now += 11 * 60_000;
  const reads = () => gh.asked.filter((r) => r.method === "GET" && /^\/app\/installations\/\d+$/.test(r.path)).length;
  const before = reads();
  const [t1, t2] = await Promise.all([installationToken(deps(), one.service, a, "acme/r5"), installationToken(deps(), two.service, a, "acme/r5")]);
  expect(reads() - before).toBe(1);
  expect(t1?.token).toStartWith("ghs_");
  expect(t2?.token).toStartWith("ghs_");
  // Never past the hour GitHub gives, whatever it said.
  expect(t1?.expiresMs).toBe(Math.min(gh.tokenEndsMs(), now + 60 * 60_000));
  // Each reaches acme/r5 alone, not the other 129 repositories of the installation: an agent's or RUNNER_ID's
  // token can't be used on the team's other repos.
  for (const t of [t1, t2]) {
    expect(gh.scoped.get(t?.token as string)).toEqual(["r5"]);
    const listed = (await github().rest("GET", "/installation/repositories?per_page=100", { auth: { bearer: t?.token as string } })) as { repositories: { full_name: string }[] };
    expect(listed.repositories.map((r) => r.full_name)).toEqual(["acme/r5"]);
  }
  // Another repository of the same installation gets a token of its own, for it alone.
  const r6 = await installationToken(deps(), one.service, a, "acme/r6");
  expect(r6?.token).not.toBe(t1?.token as string);
  expect(gh.scoped.get(r6?.token as string)).toEqual(["r6"]);
  // Asked again on the same instance: its own cache, no new mint.
  const mints = gh.minted.get(11)?.length ?? 0;
  expect((await installationToken(deps(), one.service, a, "acme/r5"))?.token).toBe(t1?.token as string);
  expect(gh.minted.get(11)?.length).toBe(mints);
  // Within the margin of its end: minted again.
  now = gh.tokenEndsMs() - 60_000;
  const later = await installationToken(deps(), one.service, a, "acme/r5");
  expect(later?.token).not.toBe(t1?.token as string);
  // Not a repository it reaches, or another team's: none.
  expect(await installationToken(deps(), one.service, a, "acme/elsewhere")).toBeUndefined();
  expect(await installationToken(deps(), one.service, b, "acme/r5")).toBeUndefined();
  // What another area calls (the merge train): the client and the App's token for one repository.
  const reached = await forRepo(two.service, a, "acme/r5", undefined, deps());
  expect(reached && "bearer" in reached.auth).toBe(true);
  expect(await forRepo(two.service, a, "acme/elsewhere", undefined, deps())).toBeUndefined();
  // Never a token in what the service wrote.
  const rows = await db.admin`select * from github_installations`;
  expect(JSON.stringify(rows)).not.toContain("ghs_");
  now = Date.UTC(2031, 4, 6, 7, 30, 0);
});

test("a person connects their own GitHub; the token is sealed, and the admin sees who is connected", async () => {
  const code = gh.signInCode("ada-gh", VERIFIER);
  const out = await owner.call<GithubConnectOutput>("github_connect", { code, codeVerifier: VERIFIER, redirectUri: CALLBACK });
  expect(out).toEqual({ me: { login: "ada-gh", userId: 7, connectedAt: new Date(now).toISOString() }, next: "The PRs agents open for your orders open as you from their next turn." });
  const got = await owner.call<GithubAppGetOutput>("github_app_get");
  expect(got.me?.login).toBe("ada-gh");
  expect(got.people?.[0]).toEqual({ person: { personId: "P1", name: "Ada" }, account: out.me });
  expect((await member.call<GithubAppGetOutput>("github_app_get")).me).toBeUndefined();
  // A code with another verifier: GitHub's words.
  const wrong = await member.call<Refused>("github_connect", { code: gh.signInCode("bo-gh", VERIFIER), codeVerifier: "w".repeat(43), redirectUri: CALLBACK });
  expect(wrong.refused).toMatchObject({ code: "failed", message: "GitHub refused (bad_verification_code): The code passed is incorrect or expired." });
  // A code begun with a challenge, traded without its verifier: GitHub refuses it.
  const bare = await member.call<Refused>("github_connect", { code: gh.signInCode("bo-gh", VERIFIER), redirectUri: CALLBACK });
  expect(bare.refused).toMatchObject({ code: "failed", message: "GitHub refused (bad_verification_code): The code passed is incorrect or expired." });
  // Team b's person connects through the same App, and doesn't see a's accounts (both have a person P1). Theirs is
  // the sign-in GitHub opens itself right after an install, with no challenge: its code connects without a verifier.
  expect((await other.call<GithubConnectOutput>("github_connect", { code: gh.signInCode("cy"), redirectUri: CALLBACK })).me.login).toBe("cy");
  expect((await other.call<GithubAppGetOutput>("github_app_get")).me?.login).toBe("cy");
  expect((await owner.call<GithubAppGetOutput>("github_app_get")).me?.login).toBe("ada-gh");
  const [row] = await db.admin<{ sealed_access: Uint8Array }[]>`select sealed_access from github_accounts where team_id = ${a}`;
  expect(Buffer.from(row?.sealed_access ?? []).toString()).not.toContain("ghu_");
  // Team b's own key doesn't open a's.
  const asB = await one.service.db.transaction(b, (tx) => sealing.open({ tx, service: one.service }, new Uint8Array(row?.sealed_access ?? [])));
  expect(asB).toBeUndefined();
  await other.call("github_disconnect");
});

test("disconnecting revokes this workspace's token at GitHub, never the account's grant: another workspace linking the same GitHub account keeps working", async () => {
  expect(gh.granted.size).toBe(1);
  const [token] = [...gh.granted];
  // Team b's person links the same GitHub account.
  await other.call<GithubConnectOutput>("github_connect", { code: gh.signInCode("ada-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  const theirs = [...gh.granted].find((t) => t !== token) as string;
  expect((await owner.call<GithubDisconnectOutput>("github_disconnect")).revoked).toBe(true);
  // The person's token went to GitHub twice: to read who they are, and to revoke it, that token alone.
  expect(sentTo(token as string)).toEqual(["GET /user", "DELETE /applications/Iv1.standin/token"]);
  expect(gh.grantsDeleted).toBe(0);
  expect([...gh.granted]).toEqual([theirs]);
  // Team b's connection still works: its token is narrowed for its agents as before.
  const narrowed = await fetch(`${gh.url}/applications/Iv1.standin/token/scoped`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${gh.app.clientId}:${gh.app.clientSecret}`).toString("base64")}` },
    body: JSON.stringify({ access_token: theirs, target: "acme", permissions: {} }),
  });
  expect(narrowed.status).toBe(200);
  gh.granted.delete(((await narrowed.json()) as { token: string }).token);
  expect((await other.call<GithubAppGetOutput>("github_app_get")).me?.login).toBe("ada-gh");
  await other.call("github_disconnect");
  expect(gh.granted.size).toBe(0);
  expect((await owner.call<GithubAppGetOutput>("github_app_get")).me).toBeUndefined();
  const [event] = await db.admin<{ data: Record<string, unknown> }[]>`select data from events where team_id = ${a} and type = 'people.changed'`;
  expect(event?.data).toMatchObject({ summary: "Ada removed their GitHub connection", data: { change: "account_removed", person: { personId: "P1", name: "Ada" } } });
  // Nothing to disconnect.
  expect((await owner.call<GithubDisconnectOutput>("github_disconnect")).revoked).toBe(false);
});

test("a person removed from the team (people's removal): lapsed in its transaction, revoked by a job after it, that token alone", async () => {
  await member.call<GithubConnectOutput>("github_connect", { code: gh.signInCode("bo-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  const [token] = [...gh.granted];
  // Team b's person links the same GitHub account: the removal from team a leaves it alone.
  await other.call<GithubConnectOutput>("github_connect", { code: gh.signInCode("bo-gh", VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
  await one.service.db.transaction(a, (tx) => removePerson(tx, "P2", undefined, now));
  const [kept] = await db.admin<{ data: { lapsed?: boolean } }[]>`select data from github_accounts where team_id = ${a} and person_id = 'P2'`;
  expect(kept?.data.lapsed).toBe(true);
  expect(gh.granted.size).toBe(2);
  // The job runs on whichever instance takes it.
  await two.jobs();
  expect(gh.granted.has(token as string)).toBe(false);
  expect(gh.grantsDeleted).toBe(0);
  expect(gh.granted.size).toBe(1);
  expect((await other.call<GithubAppGetOutput>("github_app_get")).me?.login).toBe("bo-gh");
  await other.call("github_disconnect");
  expect(gh.granted.size).toBe(0);
  expect((await db.admin`select 1 from github_accounts where team_id = ${a}`).length).toBe(0);
  // Forgetting someone never connected is nothing.
  await one.service.db.transaction(a, (tx) => forgetPerson(tx, "P9", now));
  expect((await db.admin`select 1 from jobs where team_id = ${a} and kind = 'github.forget'`).length).toBe(0);
});

test("fleetd's App comes from the service's environment: all of it or none, and an error names a variable, never a value", () => {
  const dir = mkdtempSync(join(tmpdir(), "github-app-"));
  try {
    const keyFile = join(dir, "app.pem");
    writeFileSync(keyFile, gh.app.pem);
    const full = { GITHUB_APP_ID: "4242", GITHUB_APP_SLUG: "fleetd-dev", GITHUB_APP_CLIENT_ID: "Iv1.standin", GITHUB_APP_CLIENT_SECRET: gh.app.clientSecret, GITHUB_APP_KEY_FILE: keyFile, GITHUB_APP_WEBHOOK_SECRET: gh.app.webhookSecret };
    expect(appFrom({})).toBeUndefined();
    expect(appFrom(full)).toEqual(gh.app);
    const without = { ...full, GITHUB_APP_WEBHOOK_SECRET: undefined };
    expect(() => appFrom(without)).toThrow("GITHUB_APP_WEBHOOK_SECRET is not set");
    writeFileSync(join(dir, "bad.pem"), "not a key");
    const errors = [
      () => appFrom({ ...full, GITHUB_APP_KEY_FILE: join(dir, "bad.pem") }),
      () => appFrom({ ...full, GITHUB_APP_KEY_FILE: join(dir, "none.pem") }),
      () => appFrom({ ...full, GITHUB_APP_ID: "x" }),
    ].map((fn) => {
      try {
        fn();
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(errors).toEqual(["GITHUB_APP_KEY_FILE: the file doesn't hold the App's private key (PEM, as GitHub hands it)", "GITHUB_APP_KEY_FILE: the file can't be read", "GITHUB_APP_ID isn't a GitHub App's id (a number)"]);
    for (const e of errors) expect(e).not.toContain(gh.app.clientSecret);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the client: retries and rate limits in one place ---

const github = () => new Github({ api: gh.url, web: gh.url }, { clock, sleep: instant });
