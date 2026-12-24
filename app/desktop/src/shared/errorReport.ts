// The desktop and web apps' errors for the person's own workspace (`app_error_report`), as the phone sends its own:
// the workspace keeps each in its log (on fleetd cloud, the team's rows, which ops counts per release), so a crash on
// launch day says where it happened without a support mail. Only what failed and where: the error's first line and its
// stack frames, scrubbed as the app log writes them (scrub.ts), with anything quoted longer than a name left out; the
// release; the screen as its route's shape. Never a message body, a path's query, or what the person typed.
// Shared by main (main/ipc.ts) and the web's shell (web/shell.ts).
import type { AppErrorPlatform, AppErrorReport } from "./contracts";
import { bundle } from "./analytics";
import { errorText, routeShape } from "./scrub";

/** A workspace's limit is 60 an hour a key (hub/app_errors); one window's repeating error shouldn't spend it. */
export const REPORTS_PER_HOUR = 20;
/** The same error (its first line and the frame that threw) is sent once in this long. */
const SAME_AGAIN_MS = 3_600_000;
const HOUR_MS = 3_600_000;
const MESSAGE_MAX = 500;
const STACK_MAX = 8000;

/**
 * Quoted words longer than a name: what an error's message or stack can carry of a value. A property's or a variable's
 * name ("Cannot read property 'title' of undefined") is shorter, and is what says where it failed (the phone's rule).
 */
const QUOTED = /(["'`“‘])[^\n"'`“”‘’]{25,}(["'`”’])/gu;
const unquoted = (text: string): string => text.replace(QUOTED, "$1…$2");
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** A window's side as the schema takes it: whole, 0 to 99999. */
const size = (px: number): string => String(Math.min(99_999, Math.max(0, Math.round(Number.isFinite(px) ? px : 0))));

/** What the app is and runs, which every report carries. */
export interface ReportBuild {
  readonly platform: AppErrorPlatform;
  /** The release: the app's version, or the web build's. */
  readonly build: string;
  readonly os?: string | undefined;
  /** The home directory, shown as `~` in a stack's paths. */
  readonly home?: string | undefined;
}

export interface Caught {
  /** What failed, in a few words: "the conversation", "Uncaught error", "render-process-gone". */
  readonly what: string;
  readonly error?: { readonly message: string; readonly stack?: string | undefined; readonly name?: string | undefined } | undefined;
  /** The window's hash route; sent as its shape alone. */
  readonly route?: string | undefined;
  /** The window's size, CSS pixels; 0×0 for none (main's own errors). */
  readonly window: { readonly width: number; readonly height: number };
  /** The app or its window ended on it. */
  readonly fatal?: boolean | undefined;
}

// Long chunk names plus a build hash can look like tokens. Read just the approved
// positions first, keeping them out of the report serialized for the workspace.
const positions = (stack: string) => stack.split("\n").flatMap((line) => {
  const frame = line.trim();
  if (!frame.startsWith("at ")) return [];
  const found = /\/(?:assets|out\/main)\/([\w.-]+?)(?:-[\w-]{8})?\.js:(\d{1,8}):(\d{1,8})\)?$/u.exec(frame);
  if (found === null) return [];
  const filename = `${found[1]}.js`;
  return bundle(filename) ? [{ filename, lineno: Number(found[2]), colno: Number(found[3]) }] : [];
}).slice(0, 20).reverse();
const locations = new WeakMap<AppErrorReport, ReturnType<typeof positions>>();
export const reportPositions = (report: AppErrorReport) => locations.get(report) ?? positions(report.stack);

/** `caught` as the report the workspace takes, at `nowMs`. */
export const reportOf = (caught: Caught, build: ReportBuild, nowMs: number): AppErrorReport => {
  const safe = positions(caught.error?.stack ?? "");
  const [head = "", ...frames] = caught.error === undefined ? [] : errorText(caught.error, build.home).split("\n");
  const message = unquoted([caught.what, head].filter((p) => p !== "").join(": ").replace(/\s+/gu, " ").trim());
  const report: AppErrorReport = {
    at: new Date(nowMs).toISOString(),
    build: cut(build.build, 32) || "unknown",
    fatal: caught.fatal === true,
    message: cut(message, MESSAGE_MAX) || "Error",
    platform: build.platform,
    stack: cut(unquoted(frames.map((f) => f.trim()).join("\n")), STACK_MAX),
    wide: false,
    window: `${size(caught.window.width)}x${size(caught.window.height)}`,
    ...(caught.route === undefined ? {} : { screen: cut(routeShape(caught.route), 80) }),
    ...(build.os === undefined || build.os === "" ? {} : { os: cut(build.os, 32) }),
  };
  locations.set(report, safe);
  return report;
};

/** The platform a desktop app runs on, by Node's name for it. */
export const desktopPlatform = (platform: string): AppErrorPlatform => (platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux");

/** The workspace a route names (`?at=<id>`, with several), or null. */
export const routeHub = (route: string | undefined): string | null => {
  const query = route?.split("?")[1];
  return query === undefined ? null : new URLSearchParams(query).get("at");
};

/**
 * Sends each report once to the workspace it names (`send`'s `hub`: the screen's, or null for the app's first), as it
 * comes: the same error again within the hour is left out, and past
 * REPORTS_PER_HOUR an hour the rest are. A send that fails (offline, an older workspace whose contract doesn't take the
 * platform yet) is dropped: the app log keeps every error either way.
 */
export class ErrorReports {
  readonly #send: (hub: string | null, errors: AppErrorReport[]) => Promise<unknown>;
  readonly #now: () => number;
  #hour = { start: 0, sent: 0 };
  readonly #seen = new Map<string, number>();

  constructor(send: (hub: string | null, errors: AppErrorReport[]) => Promise<unknown>, now: () => number = Date.now) {
    this.#send = send;
    this.#now = now;
  }

  /** Whether `report` went out. */
  add(report: AppErrorReport, hub: string | null): boolean {
    const now = this.#now();
    if (now - this.#hour.start >= HOUR_MS) this.#hour = { start: now, sent: 0 };
    const same = `${report.message}\n${report.stack.split("\n")[0] ?? ""}`;
    const last = this.#seen.get(same);
    if (last !== undefined && now - last < SAME_AGAIN_MS) return false;
    if (this.#hour.sent >= REPORTS_PER_HOUR) return false;
    this.#hour.sent++;
    this.#seen.set(same, now);
    if (this.#seen.size > 200) for (const [key, at] of this.#seen) if (now - at >= SAME_AGAIN_MS) this.#seen.delete(key);
    this.#send(hub, [report]).catch(() => undefined);
    return true;
  }
}
