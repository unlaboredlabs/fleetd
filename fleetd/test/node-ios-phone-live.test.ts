import { afterEach, expect, test } from "bun:test";
import { existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { recordingsDir, SimScreens } from "../src/node/device/ios/sim_screen.ts";
import { changesMade } from "../src/node/secrets/files.ts";
import { tempHome } from "./helpers.ts";

const homes: { done: () => void }[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.done();
});

/** A JPEG's start as far as its size: what a screenshot needs to count as one. */
const jpeg = (n: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 10, 3, n]);

test("a lend's recording, in the folder the simulators' recordings share, isn't swept up as a stopped node's while it goes on", async () => {
  const home = tempHome();
  homes.push(home);
  const heard: string[] = [];
  const link = {
    hub: async (_thread: string, _cwd: string, op: string, args: Record<string, unknown>) => {
      heard.push(`${op}:${String(args["state"] ?? "")}`);
      return {};
    },
    send: () => {},
  };
  const tools = { shoot: async () => jpeg(1), noDirect: true };
  const phone = new SimScreens(home.dir, link, tools);
  const sims = new SimScreens(home.dir, link, tools);
  sims.others = () => phone.recording();
  const runner = { wrapper: "/bin/true", env: {}, udid: "PHONE" };
  phone.open({ screen: { hostKey: "k", sessionId: "Bphone" }, agent: "T1", udid: "PHONE", device: "iPhone 15 on iOS 18.1", scale: 3, runner, controlFile: join(home.dir, "control") });
  // The lend has gone on for six minutes: its folder and session.json were last written when it opened.
  await changesMade();
  const dir = join(recordingsDir(home.dir), "Bphone");
  const then = (Date.now() - 6 * 60_000) / 1000;
  for (const p of [join(dir, "session.json"), dir]) utimesSync(p, then, then);
  await sims.housekeep();
  expect(existsSync(dir)).toBe(true);
  expect(heard.filter((h) => h.endsWith("uploading") || h.endsWith("recorded"))).toEqual([]);
  await phone.shutdown();
  await sims.shutdown();
});
