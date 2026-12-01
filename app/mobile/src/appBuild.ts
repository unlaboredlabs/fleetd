// The phone's own build, and whether it still takes updates. An over-the-air update reaches only builds of the runtime
// version it was made for (the native fingerprint, app.config.ts); a native change ships as a new TestFlight build
// instead, and a phone that never installs it silently stops getting updates. fleetd.sh says which runtime versions its
// channel serves updates for, newest first, in served.txt (.github/release/phone-rollout.ts servedText): a build whose
// runtime is listed, but isn't the newest, takes no more. Then the chats list says so in its title's place, until
// tapped, and Settings › App version keeps saying it, worded for where the build came from: TestFlight, or the App
// Store. A build whose runtime isn't listed (just built, its first update not out yet; a self-built app with its own
// update server) says nothing. The workspace hears all of it with each link (app_build_report), so the lead and agents
// see which build and update a phone runs. Pure, so tested (appBuild.test.ts); appBuildDevice.ts reads the phone.
import type { AppBuild } from "./desktop";

export type AppPlatform = AppBuild["platform"];

/** Where a newer build comes from: TestFlight's builds ask for edge's updates, the App Store's for stable's. */
export type Store = "testflight" | "appstore";

/**
 * The runtime versions `platform` has updates for, newest first, from served.txt ("<stage> <platform> <runtime> <update
 * id>[ back]" lines, each runtime's stages together, the newest update's runtime first) or a release's updates.txt
 * ("<platform> <runtime> <update id>", one runtime). Anything else is no line.
 */
export const servedRuntimes = (text: string, platform: AppPlatform): string[] => {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/u);
    const [p, runtime] = f[0] === "ios" || f[0] === "android" ? [f[0], f[1]] : [f[1], f[2]];
    if (p === platform && runtime !== undefined && /^[\w.-]{1,128}$/u.test(runtime) && !out.includes(runtime)) out.push(runtime);
  }
  return out;
};

/**
 * The newest runtime version with updates when this build's is an older one that has them: this build takes no more.
 * Undefined when it's the newest, or not listed at all (nothing to compare it with).
 */
export const newerRuntime = (served: readonly string[], runtime: string | null | undefined): string | undefined => {
  if (runtime === null || runtime === undefined) return undefined;
  const newest = served[0];
  return newest !== undefined && newest !== runtime && served.includes(runtime) ? newest : undefined;
};

/**
 * Where this build came from: iOS says TestFlight (`sandbox`) or the App Store (`production`) itself; else the channel
 * it asks for says it (a build that can't say, or an older iOS).
 */
export const storeOf = (environment: string | null | undefined, channel: string | null | undefined): Store =>
  environment === "production" ? "appstore" : environment === "sandbox" ? "testflight" : channel === "stable" ? "appstore" : "testflight";

/** The words for a newer build: the chats list's title, Settings' line under App version. */
export const newBuildWords = (store: Store): { readonly title: string; readonly line: string; readonly hint: string } =>
  store === "testflight"
    ? { title: "New Version in TestFlight", line: "A new version is waiting in TestFlight. This one takes no more updates.", hint: "Opens TestFlight" }
    : { title: "New Version on the App Store", line: "A new version is on the App Store. This one takes no more updates.", hint: "Opens the App Store" };

/** Whether the chats list says it: once a build is behind, until its word for that newest runtime was tapped. */
export const listSays = (newest: string | undefined, tapped: string): boolean => newest !== undefined && newest !== tapped;

const cut = (s: string, max: number): string | undefined => {
  const t = s.replace(/[\r\n]+/gu, " ").trim();
  return t === "" ? undefined : t.slice(0, max);
};

/** What the phone tells the workspace of itself (`app_build_report`), cut to what its schema takes. */
export const appBuildOf = (b: {
  readonly platform: AppPlatform;
  readonly version: string;
  readonly build: string;
  readonly runtime?: string | null | undefined;
  readonly update?: string | null | undefined;
  readonly channel?: string | null | undefined;
  readonly newestRuntime?: string | undefined;
}): AppBuild => {
  const opt = (key: "runtime" | "update" | "channel" | "newestRuntime", max: number): Partial<AppBuild> => {
    const v = b[key];
    const c = v === null || v === undefined ? undefined : cut(v, max);
    return c === undefined ? {} : { [key]: c };
  };
  return {
    platform: b.platform,
    version: cut(b.version, 32) ?? "unknown",
    build: cut(b.build, 32) ?? "unknown",
    ...opt("runtime", 128),
    ...opt("update", 64),
    ...opt("channel", 32),
    ...opt("newestRuntime", 128),
  };
};

/**
 * Whether the word fits in the list's title between its bar buttons, measured on an iPhone 17 (iOS 27.2): the
 * avatar's and +'s buttons take 68 pt each side with 8 pt clear of them, and "New Version in TestFlight" is 180 pt at
 * the default text size (it grows with it) after its 21 pt mark. Narrower (the unfolded iPhone Duo's list pane, a small
 * phone, a large text size) it goes in the capsule over the list's foot, as on the folded Duo, never under a button.
 */
export const titleFits = (listWidth: number, fontScale: number): boolean => listWidth - 2 * (68 + 8) >= 21 + 180 * fontScale;
