// electron-builder's afterExtract hook (electron-builder.yml): Electron's and Chromium's licences into the app's
// Resources/licenses, beside the rest of its notices (Help › Open Source Licences). They come from the Electron zip
// electron-builder has just unpacked, whose root holds LICENSE (LICENSE.electron.txt once a Linux unpack renamed it)
// and LICENSES.chromium.html, which the Mac packing then deletes. node_modules/electron/dist can't be the source: the
// npm package has no install script, so it is empty until Electron is first run, and a release job that packs without
// running it would ship the app without them (extraResources skips a missing file without a word). A zip without
// them fails the pack here instead.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** What the hook reads of electron-builder's context. */
export interface ExtractContext {
  readonly appOutDir: string;
  readonly electronPlatformName: string;
  readonly packager: { readonly info: { readonly framework: { readonly distMacOsAppName?: string } } };
}

/** Where they go: the unpacked Electron's Resources (the Mac bundle is renamed later, its contents kept). */
export const licencesDir = (context: ExtractContext): string =>
  context.electronPlatformName === "darwin" || context.electronPlatformName === "mas"
    ? join(context.appOutDir, context.packager.info.framework.distMacOsAppName ?? "Electron.app", "Contents", "Resources", "licenses")
    : join(context.appOutDir, "resources", "licenses");

/** Copies both, or throws naming the one the unpacked zip lacks. */
export const copyElectronLicences = (context: ExtractContext): void => {
  const electron = ["LICENSE", "LICENSE.electron.txt"].map((name) => join(context.appOutDir, name)).find((file) => existsSync(file));
  const chromium = join(context.appOutDir, "LICENSES.chromium.html");
  if (electron === undefined) throw new Error(`Electron's LICENSE isn't in ${context.appOutDir}: the app would ship without Electron's licence.`);
  if (!existsSync(chromium)) throw new Error(`LICENSES.chromium.html isn't in ${context.appOutDir}: the app would ship without Chromium's licences.`);
  const into = licencesDir(context);
  mkdirSync(into, { recursive: true });
  copyFileSync(electron, join(into, "Electron-LICENSE.txt"));
  copyFileSync(chromium, join(into, "LICENSES.chromium.html"));
};

export const afterExtract = (context: ExtractContext): void => {
  copyElectronLicences(context);
  if (context.electronPlatformName !== "darwin" || process.platform !== "darwin") return;
  const resourcesDir = join(licencesDir(context), "..");
  const contentsDir = join(resourcesDir, "..");
  const helpersDir = join(contentsDir, "Helpers");
  mkdirSync(helpersDir, { recursive: true });
  const nodeInclude = join(process.execPath, "../../include/node");
  execFileSync("/usr/bin/clang", [
    "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=12.0", "-bundle", "-undefined", "dynamic_lookup",
    "-fobjc-arc", "-framework", "UserNotifications", "-framework", "Foundation", "-I", nodeInclude,
    "build/macNotifications.m", "-o", join(resourcesDir, "macNotifications.node"),
  ]);
  execFileSync("/usr/bin/clang", [
    "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=12.0", "-bundle", "-undefined", "dynamic_lookup",
    "-fobjc-arc", "-framework", "ApplicationServices", "-framework", "CoreGraphics", "-framework", "Foundation",
    "-I", nodeInclude,
    "build/macPersonalTcc.m", "-o", join(resourcesDir, "macPersonalTcc.node"),
  ]);
  execFileSync("/usr/bin/clang", [
    "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=12.0", "-bundle", "-undefined", "dynamic_lookup",
    "-I", nodeInclude, "build/macProcesses.c", "-o", join(resourcesDir, "macProcesses.node"),
  ]);
  execFileSync("/usr/bin/clang", [
    "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=12.0", "-O2",
    "-fobjc-arc",
    "-framework", "Foundation", "-framework", "AppKit", "-framework", "ApplicationServices",
    "-framework", "CoreGraphics", "-framework", "ImageIO",
    "-weak_framework", "ScreenCaptureKit",
    "build/macPersonalScreen.m", "-o", join(helpersDir, "fleetd-mac-screen"),
  ]);
};
