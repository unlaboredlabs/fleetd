// `app_error_report`: the phone's errors land in the workspace's log, one line each with where they happened (screen,
// build, folded or not, the stack on the same line); a key sends at most an hour's worth; a malformed report is
// refused by its schema; fleetd's own workspace pulls a phone update whose reports spike (hub/app_errors/pull.ts).
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppErrorReport } from "../src/shared/contracts.ts";
import { register } from "../src/hub/app_errors/tools.ts";
import { type Caller, Registry } from "../src/hub/api/registry.ts";
import { testHub } from "./people-kit.ts";

const report = (over: Partial<AppErrorReport> = {}): AppErrorReport => ({
  at: "2026-11-26T19:18:20.000Z",
  build: "115",
  fatal: false,
  message: "TypeError: undefined is not a function",
  platform: "ios",
  stack: "TypeError: undefined is not a function\n    at Chats (index.bundle:1:2345)\n\n    in SwipingChat",
  wide: false,
  window: "466x678",
  screen: "Chats",
  update: "embedded",
  os: "27.1",
  device: "iPhone19,4",
  ...over,
});

let warned: string[] = [];
let warn: ReturnType<typeof spyOn>;
const cleanups: (() => void)[] = [];
beforeEach(() => {
  warned = [];
  warn = spyOn(console, "warn").mockImplementation((line: unknown) => void warned.push(String(line)));
});
afterEach(() => {
  warn.mockRestore();
  for (const done of cleanups.splice(0)) done();
});

const flushMicrotasks = () => Promise.resolve();

test("a report the schema doesn't admit is refused, and nothing is logged", async () => {
  const kit = testHub();
  cleanups.push(() => kit.hub.db.close());
  const phone = kit.device();
  for (const bad of [{ errors: [] }, { errors: [report({ window: "wide" })] }, { errors: [report({ message: "" })] }, { errors: Array.from({ length: 21 }, () => report()) }]) {
    await expect(kit.call(phone, "app_error_report", bad)).rejects.toThrow();
  }
  expect(warned).toHaveLength(0);
});

// fleetd's own workspace (update settings' ring "first" with reportTo) pulls a phone update whose reports spike.
const UPDATE = "11111111-2222-3333-4444-555555555555";
/** The pulls asked for, as "<repo> <update id>". */
const pulls: string[] = [];
function ownWorkspace(settings: object = { ring: "first", reportTo: "unlaboredlabs/fleetd" }) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "app-errors-"));
  mkdirSync(join(home, "update"));
  writeFileSync(join(home, "update", "settings.json"), JSON.stringify(settings));
  const kit = testHub({ home });
  cleanups.push(() => kit.hub.db.close());
  // The tool with a pull that only notes what it was asked, never gh.
  const tools = new Registry();
  register(tools, async (repo, id) => void pulls.push(`${repo} ${id}`));
  const send = (caller: Caller, errors: AppErrorReport[]) => tools.call(kit.hub, caller, "app_error_report", { errors });
  return { home, kit, send };
}

test("on fleetd's own workspace, a fatal report on an over-the-air update pulls it from the rollout, once", async () => {
  pulls.length = 0;
  const { home, kit, send } = ownWorkspace();
  const phone = kit.device();
  await send(phone, [report({ update: UPDATE, fatal: true }), report({ update: UPDATE, fatal: true })]);
  await send(phone, [report({ update: UPDATE, fatal: true })]);
  await flushMicrotasks();
  expect(pulls).toEqual([`unlaboredlabs/fleetd ${UPDATE}`]);
  expect(warned).toContain(`app error: pulling phone update ${UPDATE} (1 fatal error report)`);
  // Only counts are kept: no message, no stack.
  const kept = readFileSync(join(home, "update", "phone-errors.json"), "utf8");
  expect(kept).toContain(UPDATE);
  expect(kept).not.toContain("TypeError");
});

test("caught reports pull an update only past a few and at twice the rate of the one before", async () => {
  pulls.length = 0;
  const { kit, send } = ownWorkspace();
  const phone = kit.device();
  const before = "00000000-0000-4000-8000-000000000000";
  // The update before: 2 caught in the hour until the next one was first reported.
  await send(phone, Array.from({ length: 2 }, () => report({ update: before })));
  kit.clock.advance(3_600_000);
  // This one: 3 caught is never enough, whatever the rate; a 4th, far over 2 an hour, is.
  await send(phone, Array.from({ length: 3 }, () => report({ update: UPDATE })));
  await flushMicrotasks();
  expect(pulls).toEqual([]);
  await send(phone, [report({ update: UPDATE })]);
  await flushMicrotasks();
  expect(pulls).toEqual([`unlaboredlabs/fleetd ${UPDATE}`]);
  // A build's own bundle has nothing to pull.
  await send(phone, [report({ update: "embedded", fatal: true })]);
  await flushMicrotasks();
  expect(pulls).toHaveLength(1);
});

test("any other workspace counts nothing and pulls nothing", async () => {
  pulls.length = 0;
  for (const settings of [{}, { ring: "first" }, { reportTo: "unlaboredlabs/fleetd" }]) {
    const { home, kit, send } = ownWorkspace(settings);
    await send(kit.device(), [report({ update: UPDATE, fatal: true })]);
    expect(existsSync(join(home, "update", "phone-errors.json"))).toBe(false);
  }
  await flushMicrotasks();
  expect(pulls).toEqual([]);
});

