// `app_build_report`: a phone says which build it runs each time it links; the workspace keeps it on that device, which
// people_list shows (to its person, and to an admin for anyone's), and a change is one line of its log.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { AppBuild, AppBuildReportOutput, PeopleListOutput } from "../src/shared/contracts.ts";
import { appWords } from "../src/hub/app_builds/tools.ts";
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

test("the app a phone reports shows on its device in people_list, as it last said, with when", async () => {
  const kit = testHub();
  const phone = kit.device(undefined, undefined, "Ada's iPhone");
  const laptop = kit.device();
  expect((await kit.call<AppBuildReportOutput>(phone, "app_build_report", { app: app() })).changed).toBe(true);
  kit.clock.advance(60_000);
  const behind = app({ newestRuntime: "993728c792e31594ace176d6f5fcdf7d8773c778" });
  expect((await kit.call<AppBuildReportOutput>(phone, "app_build_report", { app: behind })).changed).toBe(true);
  const list = await kit.call<PeopleListOutput>(laptop, "people_list");
  const mine = list.devices.find((d) => d.keyId === phone.keyId);
  expect(mine?.app).toEqual({ ...behind, reportedAt: new Date(kit.clock.now()).toISOString() });
  expect(list.devices.find((d) => d.keyId === laptop.keyId)?.app).toBeUndefined();
});

test("the same app again is no change, and logs nothing more; a new update is one line", async () => {
  const kit = testHub();
  const phone = kit.device(undefined, undefined, "Ada's iPhone");
  await kit.call(phone, "app_build_report", { app: app() });
  expect((await kit.call<AppBuildReportOutput>(phone, "app_build_report", { app: app() })).changed).toBe(false);
  expect(said).toHaveLength(1);
  expect(said[0]).toStartWith("app on Ada's iPhone (");
  expect(said[0]).toEndWith("): ios 0.9.196 (196) runtime 5aa98fae2d079eb0ed66e5aa48ae58a714502598 update 87ca2c43-a895-6e50-85f3-bfdd9e73e3f0 edge");
  await kit.call(phone, "app_build_report", { app: app({ update: "embedded" }) });
  expect(said).toHaveLength(2);
});

test("a build behind says what it can't take", () => {
  expect(appWords(app({ newestRuntime: "9937", update: undefined, runtime: undefined, channel: undefined }))).toBe(
    "ios 0.9.196 (196) behind: updates are for runtime 9937 now, a newer build takes them",
  );
});

test("an agent key reports no app, and a report the schema doesn't admit is refused", async () => {
  const kit = testHub();
  expect((await refusal(kit.call(kit.agent(), "app_build_report", { app: app() }))).code).toBe("forbidden");
  const phone = kit.device();
  for (const bad of [{}, { app: { platform: "ios", version: "0.9.1" } }, { app: app({ platform: "mac" as AppBuild["platform"] }) }, { app: app({ version: "0.9\n1" }) }]) {
    await expect(kit.call(phone, "app_build_report", bad)).rejects.toThrow();
  }
  expect(said).toHaveLength(0);
});
