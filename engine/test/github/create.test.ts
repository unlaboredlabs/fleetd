// A repository made on GitHub for a bot's lead (src/github/create.ts), against the stand-in GitHub: on an organization
// with the team's installation there, on a person's own account with that person's sign-in; a permission not granted is
// named with the page that grants it; and no token of the App's for one repository ever holds the permission that
// creates (and deletes) repositories, though the App has it.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type Deps, installationToken } from "../../src/github/app.ts";
import { githubArea } from "../../src/github/area.ts";
import { createRepo } from "../../src/github/create.ts";
import type { Sealing } from "../../src/github/sealing.ts";
import { open, seal } from "../../src/vault/team_keys.ts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, mcpClient, type TestDb, team, stopWith } from "../harness.ts";
import { bound, GRANTED, type StandIn, standIn } from "./standin.ts";

const now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };
const sealing: Sealing = { seal, open };
const VERIFIER = "v".repeat(43);
const CALLBACK = "http://127.0.0.1:43124/github/callback";
const ADMIN = { ...GRANTED, administration: "write" };

let db: TestDb;
let gh: StandIn;
let one: Instance;
let deps: Deps;
let a: string;

/** Team `a`'s person, whose device connects their GitHub as `login`. */
async function connected(personId: string, name: string, login: string): Promise<void> {
  const secret = `fld_${randomBytes(16).toString("hex")}`;
  const hash = new Bun.CryptoHasher("sha256").update(secret).digest("hex");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, ${personId}, ${name}, 'owner', ${now})`;
  await db.admin`insert into agent_keys (team_id, key_id, hash, prefix, name, grants, created_ms, kind, person_id)
    values (${a}, ${`K-${personId}`}, ${hash}, ${secret.slice(0, 8)}, ${name}, ${JSON.stringify([{ role: "admin", machines: "*" }])}, 0, 'human', ${personId})`;
  const device = await mcpClient([one.httpPort], "a", secret);
  await device.call("github_connect", { code: gh.signInCode(login, VERIFIER), codeVerifier: VERIFIER, redirectUri: CALLBACK });
}

beforeAll(async () => {
  db = await database();
  gh = standIn();
  deps = { endpoints: { api: gh.url, web: gh.url }, sealing, sleep: async () => {}, app: gh.app };
  a = await team(db, "a");
  one = await instance(db, "one", { clock, areas: [githubArea(deps)] });
  gh.installs = [
    { id: 21, account: "acme", all: false, repos: ["acme/site"], permissions: ADMIN },
    { id: 22, account: "solo", type: "User", all: false, repos: ["solo/notes"], permissions: ADMIN },
  ];
  await bound(db.admin, a, { id: 21, account: "acme" });
  await bound(db.admin, a, { id: 22, account: "solo", type: "User" });
  await connected("P1", "Ada", "solo");
});
afterAll(() => stopWith(() => gh.stop(), db, one));
beforeEach(() => {
  gh.appPermissions = { ...ADMIN };
  for (const i of gh.installs) i.permissions = ADMIN;
});

const create = (input: Parameters<typeof createRepo>[3]) => createRepo(deps, one.service, a, input);
const refusal = (input: Parameters<typeof createRepo>[3]) =>
  create(input).then(
    () => undefined,
    (e: { code?: string; message: string; fix?: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );

test("on an organization: the installation's token, asking for the create permission alone, makes it with a README", async () => {
  const made = await create({ name: "mail", private: false, owner: "acme", description: "An email client" });
  expect(made).toEqual({ full: "acme/mail", url: "https://github.com/acme/mail", private: false });
  const asked = gh.made.find((m) => m.full === "acme/mail");
  expect(asked).toMatchObject({ private: false, autoInit: true, description: "An email client" });
  expect(gh.tokenPermissions.get(asked?.token ?? "")).toEqual({ administration: "write", metadata: "read" });
  // The bot's repo is reached at once: its token is the one every repo bot gets.
  expect(await installationToken(deps, one.service, a, "acme/mail")).toBeDefined();
});

test("a permission not granted is named, with the one page that grants it; never a token to paste", async () => {
  gh.installs[0]!.permissions = GRANTED;
  const r = await refusal({ name: "wiki", private: false, owner: "acme" });
  expect(r).toEqual({
    code: "failed",
    message: `Creating a repo on acme needs the "Administration" (Read and write) permission, which acme's GitHub connection hasn't granted fleetd's App yet.`,
    fix: `acme's GitHub admin accepts it at ${gh.url}/organizations/acme/settings/installations/21 (Review request), then ask again`,
  });
  // The App itself doesn't ask for it: fleetd's to fix, said as such.
  gh.appPermissions = { ...GRANTED };
  const app = await refusal({ name: "wiki", private: false, owner: "acme" });
  expect(app?.message).toContain("fleetd's GitHub App doesn't ask GitHub for the \"Administration\" (Read and write) permission yet");
  expect(app?.fix).toContain("never ask them for a token");
  expect(gh.made.some((m) => m.full === "acme/wiki")).toBe(false);
});

test("a token for one repository never holds the create permission, though the installation grants it", async () => {
  const token = await installationToken(deps, one.service, a, "acme/site", 59 * 60_000);
  expect(token).toBeDefined();
  expect(gh.tokenPermissions.get(token?.token ?? "")).toEqual(GRANTED);
  // A token GitHub made wider than asked is revoked, never handed out.
  const withIt = [...gh.scoped.keys()].filter((t) => gh.tokenPermissions.get(t)?.administration !== undefined);
  expect(withIt.length).toBeGreaterThan(0);
  expect(withIt.filter((t) => !gh.revoked.has(t))).toEqual([]);
});
