// `app_build_report`: a phone says which build it runs each time it links; the workspace keeps it on that device, which
// people_list shows (to its person, and to an admin for anyone's), and a change is one line of its log.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { AppBuild } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";

const app = (over: Partial<AppBuild> = {}): AppBuild => ({
  platform: "ios",
  version: "0.9.196",
  build: "196",
  runtime: "5aa98fae2d079eb0ed66e5aa48ae58a714502598",
  update: "87ca2c43-a895-6e50-85f3-bfdd9e73e3f0",
  channel: "edge",
  ...over,
});

let said: string[] = [];
let info: ReturnType<typeof spyOn>;
beforeEach(() => {
  said = [];
  info = spyOn(console, "info").mockImplementation((line: unknown) => void said.push(String(line)));
});
afterEach(() => info.mockRestore());

test("an agent key reports no app, and a report the schema doesn't admit is refused", async () => {
  const kit = testHub();
  expect((await refusal(kit.call(kit.agent(), "app_build_report", { app: app() }))).code).toBe("forbidden");
  const phone = kit.device();
  for (const bad of [{}, { app: { platform: "ios", version: "0.9.1" } }, { app: app({ platform: "web" as AppBuild["platform"] }) }, { app: app({ version: "0.9\n1" }) }]) {
    await expect(kit.call(phone, "app_build_report", bad)).rejects.toThrow();
  }
  expect(said).toHaveLength(0);
});

test("the desktop app reports its build and the renderer hot update its windows run, each new one a change", async () => {
  const kit = testHub();
  const mac = kit.device();
  const desktop = { platform: "mac", version: "0.9.252", build: "0.9.252", update: "embedded" } satisfies AppBuild;
  expect(await kit.call(mac, "app_build_report", { app: desktop })).toEqual({ changed: true });
  // Linked again on the same build: no change, no line.
  expect(await kit.call(mac, "app_build_report", { app: desktop })).toEqual({ changed: false });
  // Its windows took a renderer hot update.
  expect(await kit.call(mac, "app_build_report", { app: { ...desktop, update: "0.9.253" } })).toEqual({ changed: true });
  expect(said).toEqual([expect.stringContaining("mac 0.9.252 (0.9.252) update embedded"), expect.stringContaining("mac 0.9.252 (0.9.252) update 0.9.253")]);
});
