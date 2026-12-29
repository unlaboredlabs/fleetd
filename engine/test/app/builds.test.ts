import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { AppBuild, AppBuildReportOutput } from "fleetd/contracts";
import type { Instance } from "../../src/instance.ts";
import { database, instance, key, mcpClient, type TestDb, team, stopCluster } from "../harness.ts";

let now = Date.UTC(2026, 11, 1, 11, 0);
const clock = { now: () => now };
type Refused = { refused: { code: string; message: string } };

const app = (over: Partial<AppBuild> = {}): AppBuild => ({
  platform: "ios",
  version: "0.9.196",
  build: "196",
  runtime: "0123456789abcdef0123456789abcdef01234567",
  update: "00000000-0000-4000-8000-000000000001",
  channel: "edge",
  ...over,
});

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let adaPhone: string;
let beaPhone: string;
let botKey: string;

let said: string[] = [];
let info: ReturnType<typeof spyOn>;
beforeEach(() => {
  said = [];
  info = spyOn(console, "info").mockImplementation((line: unknown) => void said.push(String(line)));
});
afterEach(() => info.mockRestore());

beforeAll(async () => {
  db = await database();
  [a, b] = [await team(db, "a"), await team(db, "b")];
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_aaaaaaaa', 'Ada', 'owner', 0), (${a}, 'p_cccccccc', 'Cee', 'member', 0), (${b}, 'p_bbbbbbbb', 'Bea', 'owner', 0)`;
  adaPhone = await key(db, a, "Ada's iPhone", { role: "admin", human: true, person: "p_aaaaaaaa" });
  beaPhone = await key(db, b, "Bea's iPhone", { role: "admin", human: true, person: "p_bbbbbbbb" });
  botKey = await key(db, a, "bot", { role: "admin" });
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
});
afterAll(() => stopCluster(db, one, two));

const rows = (teamId: string) => db.admin<{ key_id: string; app: string; reported_ms: string }[]>`select key_id, app, reported_ms from app_builds where team_id = ${teamId} order by key_id`;

test("an agent key reports no app, another team's key is refused here, and a report the schema doesn't admit is refused", async () => {
  await db.admin`delete from app_builds`;
  const bot = await mcpClient([one.httpPort], "a", botKey);
  expect((await bot.call<Refused>("app_build_report", { app: app() })).refused.code).toBe("forbidden");
  const stranger = await mcpClient([one.httpPort], "a", beaPhone);
  await expect(stranger.call("app_build_report", { app: app() })).rejects.toThrow();
  const phone = await mcpClient([two.httpPort], "a", adaPhone);
  for (const bad of [{}, { app: { platform: "ios", version: "0.9.1" } }, { app: app({ platform: "web" as AppBuild["platform"] }) }, { app: app({ version: "0.9\n1" }) }]) {
    expect((await phone.call<Refused>("app_build_report", bad)).refused.code).toBe("invalid");
  }
  expect(await rows(a)).toEqual([]);
  expect(await rows(b)).toEqual([]);
  expect(said).toEqual([]);
  // Its own team's address takes it, into its own team's rows.
  const own = await mcpClient([two.httpPort], "b", beaPhone);
  expect(await own.call<AppBuildReportOutput>("app_build_report", { app: app() })).toEqual({ changed: true });
  expect(await rows(a)).toEqual([]);
  expect(await rows(b)).toHaveLength(1);
});
