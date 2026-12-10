// The desktop app tells each workspace which build it runs (`app_build_report`), as the phone app does: each time it
// links, and again once a window's page loads a renderer hot update's page, so the workspace (and the cloud's ops,
// which keeps when each build was first seen) knows when each build and hot update arrived on this computer, not only
// once it logs an error (app_error_report). A workspace that refused it (an older one, whose schema takes only the
// phone's platforms) or didn't answer hears it again at the next link or page load. Pure but for `send`, so tested
// (buildReport.test.ts).
import type { AppBuild, AppBuildPlatform } from "../shared/contracts";
import type { CallOutcome } from "../shared/hub";

/** The platform as the workspace names it. */
export const buildPlatform = (platform: string): AppBuildPlatform => (platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux");

const cut = (s: string, max: number): string => s.replace(/[\r\n]+/gu, " ").trim().slice(0, max);

/**
 * What the app says of itself: `version` is app.getVersion() (0.MINOR.PATCH, build metadata aside), `build` all of it,
 * `page` the renderer hot update its windows load (renderer-hot.ts version()), or null for the build's own page.
 */
export const desktopBuild = (b: { readonly platform: AppBuildPlatform; readonly version: string; readonly page: string | null }): AppBuild => {
  const whole = cut(b.version, 32) || "unknown";
  return {
    platform: b.platform,
    version: cut(whole.split("+")[0] ?? whole, 32) || "unknown",
    build: whole,
    update: b.page === null ? "embedded" : cut(b.page, 64) || "embedded",
  };
};

/** Sends each workspace this app's build: on its link, and when the build its windows run changes. */
export class BuildReports {
  readonly #send: (hub: string, app: AppBuild) => Promise<CallOutcome>;
  readonly #build: () => AppBuild;
  /** What each workspace was last sent, and took or is taking; gone when it refused or didn't answer. */
  readonly #sent = new Map<string, string>();

  constructor(send: (hub: string, app: AppBuild) => Promise<CallOutcome>, build: () => AppBuild) {
    this.#send = send;
    this.#build = build;
  }

  /** `hub` linked (again): it hears the build, as the phone's link says it each time. */
  linked(hub: string): void {
    this.#sent.delete(hub);
    this.#report(hub);
  }

  /** A window's page loaded: each of `hubs` (the linked ones) hears the build when it isn't what it was last sent. */
  loaded(hubs: readonly string[]): void {
    for (const hub of hubs) this.#report(hub);
  }

  #report(hub: string): void {
    const app = this.#build();
    const said = JSON.stringify(app);
    if (this.#sent.get(hub) === said) return;
    this.#sent.set(hub, said);
    const forget = () => {
      if (this.#sent.get(hub) === said) this.#sent.delete(hub);
    };
    void this.#send(hub, app).then((outcome) => {
      if (!outcome.ok) forget();
    }, forget);
  }
}
