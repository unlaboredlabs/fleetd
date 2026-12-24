// One active workspace per app window. The desktop renderer has no network access. Main and
// the web shell recheck the *current connection* on every send, including after a reconnect.
import { allowedEvent, appScreen, bundle } from "./analytics";
import { analyticsKey, type MetricsAction } from "./metricsGrant";
import type { AppAnalytics, AppErrorReport } from "./contracts";

// Only the bundle's static name and numeric position survive. No error text, function,
// address, route, filesystem path or source line is part of the second report.
const exceptionOf = (report: AppErrorReport) => {
  const type = /\b(TypeError|RangeError|SyntaxError|ReferenceError|URIError|AggregateError):/u.exec(report.message)?.[1] ?? "Error";
  const frames = report.stack.split("\n").flatMap((line) => {
    const found = /\/(?:assets|out\/main)\/([\w.-]+?)(?:-[\w-]{8})?\.js:(\d{1,8}):(\d{1,8})\)?$/u.exec(line);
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
  #pending: AbortController | undefined;
  #batch: object[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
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
    this.#pending?.abort();
    this.#pending = undefined;
    this.#batch = [];
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  error(hub: string, report: AppErrorReport): void {
    if (this.#active?.hub !== hub) return;
    // Workspace reports shorten a web commit to 32 characters. Keep the full build here,
    // but preserve the exact page version of a desktop window after a hot update.
    const release = this.#surface === "web" ? this.#build() : report.build;
    this.#capture(hub, "$exception", { screen: this.#active.screen, $exception_list: exceptionOf(report) }, release);
  }

  #capture(hub: string, event: string, fields: Record<string, unknown> = {}, release = this.#build()): void {
    const active = this.#active;
    if (active?.hub !== hub || this.#batch.length >= 32) return;
    const grant = this.#grant(hub);
    if (grant === undefined || analyticsKey(grant) !== active.key) return;
    const properties = {
      ...fields, release, surface: this.#surface, workspace_id: grant.workspaceId,
      ...(grant.test === true ? { test: true } : {}), ...(grant.internal === true ? { internal: true } : {}),
    };
    if (!allowedEvent(event, properties)) return;
    this.#batch.push({
      event, timestamp: new Date().toISOString(),
      properties: { ...properties, distinct_id: grant.distinctId, $geoip_disable: true, $process_person_profile: false },
    });
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      const idle = (globalThis as { requestIdleCallback?: (fn: () => void, options: { timeout: number }) => void }).requestIdleCallback;
      const batch = this.#batch;
      const send = () => {
        if (batch !== this.#batch) return;
        this.#timer = undefined;
        this.#batch = [];
        const current = this.#grant(hub);
        if (this.#pending || !current || analyticsKey(current) !== active.key) return;
        void this.#post(current.host, JSON.stringify({ api_key: current.token, batch }));
      };
      if (idle) idle(send, { timeout: 1000 });
      else send();
    }, 1000);
  }

  // Best effort, bounded, never retried or persisted. An extension can even throw synchronously.
  async #post(host: string, body: string): Promise<void> {
    const controller = new AbortController();
    this.#pending = controller;
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      await fetch(`${host}/batch/`, {
        method: "POST", body, headers: { "Content-Type": "application/json" }, credentials: "omit",
        referrerPolicy: "no-referrer", redirect: "error", signal: controller.signal,
      });
    } catch {
      // Analytics failures never become app errors.
    } finally {
      clearTimeout(timer);
      if (this.#pending === controller) this.#pending = undefined;
    }
  }
}
