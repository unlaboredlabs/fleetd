// One active workspace per app window. The desktop renderer has no network access. Main and
// the web shell recheck the *current connection* on every send, including after a reconnect.
import { allowedEvent, analyticsGrant, analyticsKey, appScreen, bundle } from "./analytics";
import type { AppAnalytics, AppErrorReport } from "./contracts";
import type { HubState } from "./hub";

export type MetricsAction = { key: string; screen: string } | "account_connected" | "approval_answered" | null;

export const liveGrant = (cloud: boolean, state: HubState | undefined): AppAnalytics | undefined =>
  cloud && state?.phase === "live" && analyticsGrant(state.analytics) ? state.analytics : undefined;

// Only the bundle's static name and numeric position survive. No error text, function,
// address, route, filesystem path or source line is part of the second report.
const exceptionOf = (report: AppErrorReport) => {
  const type = /\b(TypeError|RangeError|SyntaxError|ReferenceError|URIError|AggregateError):/u.exec(report.message)?.[1] ?? "Error";
  const frames = report.stack.split("\n").flatMap((line) => {
    const found = /\/(?:assets|out\/main)\/([A-Za-z]+)(?:-[\w-]{8})?\.js:(\d{1,8}):(\d{1,8})\)?$/u.exec(line);
    if (found === null) return [];
    const filename = `${found[1]}.js`;
    if (!bundle(filename)) return [];
    return [{ platform: "custom", lang: "javascript", filename, lineno: Number(found[2]), colno: Number(found[3]), resolved: true, in_app: true }];
  }).slice(0, 20).reverse();
  return [{ type, value: "", mechanism: { handled: !report.fatal, synthetic: false }, stacktrace: { type: "raw", frames } }];
};

export class AppMetrics {
  readonly #grant: (hub: string) => AppAnalytics | undefined;
  readonly #surface: "web" | "desktop" | "phone";
  readonly #build: () => string;
  readonly #pending = new Set<AbortController>();
  #active: { hub: string; key: string; screen: string } | undefined;

  constructor(surface: "web" | "desktop" | "phone", build: () => string, grant: (hub: string) => AppAnalytics | undefined) {
    this.#surface = surface;
    this.#build = build;
    this.#grant = grant;
  }

  update(hub: string, action: MetricsAction): void {
    if (typeof action === "string") {
      this.#capture(hub, action);
      return;
    }
    const previous = this.#active;
    const grant = action === null ? undefined : this.#grant(hub);
    if (action === null || grant === undefined || analyticsKey(grant) !== action.key || !appScreen(action.screen)) {
      this.stop();
      return;
    }
    const opening = previous?.key !== action.key || previous.hub !== hub;
    if (opening) this.stop();
    this.#active = { hub, ...action };
    if (opening) this.#capture(hub, "app_opened");
    if (opening || previous.screen !== action.screen) this.#capture(hub, "screen_opened", { screen: action.screen });
  }

  stop(): void {
    this.#active = undefined;
    for (const controller of this.#pending) controller.abort();
    this.#pending.clear();
  }

  error(hub: string, report: AppErrorReport): void {
    if (this.#active?.hub !== hub) return;
    this.#capture(hub, "$exception", { screen: this.#active.screen, $exception_list: exceptionOf(report) }, report.build);
  }

  #capture(hub: string, event: string, fields: Record<string, unknown> = {}, release = this.#build()): void {
    const active = this.#active;
    if (active?.hub !== hub || this.#pending.size >= 6) return;
    const grant = this.#grant(hub);
    if (grant === undefined || analyticsKey(grant) !== active.key) return;
    const properties = {
      ...fields, release, surface: this.#surface, workspace_id: grant.workspaceId,
      ...(grant.test === true ? { test: true } : {}), ...(grant.internal === true ? { internal: true } : {}),
    };
    if (!allowedEvent(event, properties)) return;
    const body = JSON.stringify({
      event,
      properties: { ...properties, token: grant.token, distinct_id: grant.distinctId, $geoip_disable: true, $process_person_profile: false },
    });
    void this.#post(grant.host, body);
  }

  // Best effort, bounded, never retried or persisted. An extension can even throw synchronously.
  async #post(host: string, body: string): Promise<void> {
    const controller = new AbortController();
    this.#pending.add(controller);
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(`${host}/i/v0/e/`, {
        method: "POST", body, headers: { "Content-Type": "text/plain" }, credentials: "omit",
        referrerPolicy: "no-referrer", redirect: "error", signal: controller.signal,
      });
    } catch {
      // Analytics failures never become app errors.
    } finally {
      clearTimeout(timer);
      this.#pending.delete(controller);
    }
  }
}
