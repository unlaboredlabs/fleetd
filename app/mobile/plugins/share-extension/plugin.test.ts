// What the share extension's plugin does to the native project, with app.config.ts's plugins in its order, on the
// Xcode project a prebuild makes before them (test/project.pbxproj): the extension's target, embedded once beside the
// notification extension, its files and the keychain group both read.
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigContext, ExpoConfig } from "expo/config";
import { describe, expect, it } from "vitest";
import appConfig from "../../app.config";

const require = createRequire(import.meta.url);
const xcode = require("xcode") as { project(path: string): Project };
const plist = require("@expo/plist").default as { parse(text: string): Record<string, unknown> };
const { TARGET, addShareTarget } = require("./index.js") as {
  SOURCES: string[];
  TARGET: string;
  addShareTarget(project: Project, appId: string): void;
  findTarget(project: Project): Target["pbxNativeTarget"] | undefined;
};

interface Ref {
  value: string;
  comment: string;
}
interface Target {
  uuid: string;
  pbxNativeTarget: { buildPhases: Ref[]; buildConfigurationList: string; productType: string; dependencies: Ref[] };
}
interface Project {
  parseSync(): Project;
  writeSync(): string;
  pbxNativeTargetSection(): Record<string, unknown>;
  findTargetKey(name: string): string;
  getFirstTarget(): { uuid: string; firstTarget: Target["pbxNativeTarget"] };
  hash: { project: { objects: Record<string, Record<string, any>> } };
}

type Mod = (config: Record<string, unknown>) => Promise<{ modResults: unknown }>;

const GROUP = "$(AppIdentifierPrefix)sh.fleetd.app.push";

/** app.config.ts's own plugins, in its order, on the fixture project; what each mod made, and where it wrote. */
const prebuild = async () => {
  const base = appConfig({ projectRoot: process.cwd() } as ConfigContext);
  let config: ExpoConfig & { mods?: Record<string, Record<string, Mod>> } = { ...base, version: "0.9.42", ios: { ...base.ios, bundleIdentifier: "sh.fleetd.app", buildNumber: "42" } };
  for (const plugin of base.plugins ?? []) {
    if (typeof plugin === "string" && plugin.startsWith("./plugins/") && plugin !== "./plugins/android-signing") {
      config = (require(join("../..", plugin)) as (c: typeof config) => typeof config)(config);
    }
  }
  const root = mkdtempSync(join(tmpdir(), "share-extension-"));
  const modRequest = { platform: "ios", projectRoot: root, platformProjectRoot: join(root, "ios"), projectName: "fleetd", introspect: false };
  const mods = config.mods?.ios ?? {};
  const run = async (name: string, modResults: unknown) => (await mods[name]!({ ...config, modResults, modRequest: { ...modRequest, modName: name } })).modResults;
  const project = (await run("xcodeproj", xcode.project(join(__dirname, "test/project.pbxproj")).parseSync())) as Project;
  const entitlements = (await run("entitlements", {})) as Record<string, unknown>;
  await run("dangerous", undefined);
  return { project, entitlements, root };
};


const { project, entitlements, root } = await prebuild();

describe("plugins/share-extension", () => {

  it("adds nothing to a project that has it (expo prebuild without --clean)", () => {
    const before = project.writeSync();
    addShareTarget(project, "sh.fleetd.app");
    expect(project.writeSync()).toBe(before);
  });

  it("gives the app the keychain group the extension reads the pairing from", () => {
    expect(entitlements["keychain-access-groups"]).toEqual([GROUP]);
    const own = plist.parse(readFileSync(join(root, "ios", TARGET, `${TARGET}.entitlements`), "utf8"));
    expect(own).toEqual({ "keychain-access-groups": [GROUP] });
  });
});
