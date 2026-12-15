import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigContext, ExpoConfig } from "expo/config";
import { describe, expect, it } from "vitest";
import appConfig from "../../app.config";

const require = createRequire(import.meta.url);
const xcode = require("xcode") as { project(path: string): { parseSync(): unknown } };
const plist = require("@expo/plist").default as { parse(text: string): Record<string, unknown> };
const { TARGET } = require("./index.js") as { TARGET: string };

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
  await run("xcodeproj", xcode.project(join(__dirname, "test/project.pbxproj")).parseSync());
  const entitlements = (await run("entitlements", {})) as Record<string, unknown>;
  await run("dangerous", undefined);
  return { entitlements, root };
};

const { entitlements, root } = await prebuild();

describe("plugins/share-extension", () => {
  it("gives the app the keychain group the extension reads the pairing from", () => {
    expect(entitlements["keychain-access-groups"]).toEqual([GROUP]);
    const own = plist.parse(readFileSync(join(root, "ios", TARGET, `${TARGET}.entitlements`), "utf8"));
    expect(own).toEqual({ "keychain-access-groups": [GROUP] });
  });
});
