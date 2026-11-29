// The Electron and Chromium licences the app ships (Help › Open Source Licences) come from the Electron zip
// electron-builder unpacks (scripts/electronLicences.ts, its afterExtract), never node_modules/electron/dist: that is
// empty until Electron first runs, and a release job that packs without running it shipped the app without them, as
// extraResources skips a missing file without failing.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { copyElectronLicences, type ExtractContext } from "../../scripts/electronLicences";

const ROOT = join(import.meta.dirname, "../..");
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An unpacked Electron zip, as electron-builder leaves it for its afterExtract: `files` at its root. */
const unpacked = (platform: string, files: Record<string, string>): ExtractContext => {
  const appOutDir = mkdtempSync(join(tmpdir(), "electron-unpacked-"));
  made.push(appOutDir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(appOutDir, name), text);
  if (platform === "darwin") mkdirSync(join(appOutDir, "Electron.app", "Contents", "Resources"), { recursive: true });
  return { appOutDir, electronPlatformName: platform, packager: { info: { framework: { distMacOsAppName: "Electron.app" } } } };
};

it("electron-builder.yml takes them from the unpacked zip, not from node_modules/electron/dist", () => {
  const config = readFileSync(join(ROOT, "electron-builder.yml"), "utf8");
  expect(config).toMatch(/^afterExtract: \.\/scripts\/electronLicences\.ts$/mu);
  expect(config).not.toMatch(/from: node_modules\/electron\//u);
});

it("copies Electron's LICENSE and Chromium's licences into the Mac app's Resources/licenses", () => {
  const context = unpacked("darwin", { LICENSE: "MIT Electron", "LICENSES.chromium.html": "<html>chromium</html>" });
  copyElectronLicences(context);
  const into = join(context.appOutDir, "Electron.app", "Contents", "Resources", "licenses");
  expect(readFileSync(join(into, "Electron-LICENSE.txt"), "utf8")).toBe("MIT Electron");
  expect(readFileSync(join(into, "LICENSES.chromium.html"), "utf8")).toBe("<html>chromium</html>");
});

it("on Linux takes the LICENSE the unpack renamed, into resources/licenses", () => {
  const context = unpacked("linux", { "LICENSE.electron.txt": "MIT Electron", "LICENSES.chromium.html": "<html>chromium</html>" });
  copyElectronLicences(context);
  expect(readFileSync(join(context.appOutDir, "resources", "licenses", "Electron-LICENSE.txt"), "utf8")).toBe("MIT Electron");
});

it("fails the pack when the zip lacks either, rather than shipping without them", () => {
  expect(() => copyElectronLicences(unpacked("linux", { "LICENSES.chromium.html": "x" }))).toThrow(/Electron's LICENSE/u);
  expect(() => copyElectronLicences(unpacked("darwin", { LICENSE: "x" }))).toThrow(/LICENSES\.chromium\.html/u);
});
