// Connect GitHub on a self-hosted workspace, in one trip (shared/githubTrip.ts): main listens on a loopback port and
// opens it in the browser, which goes on to GitHub to make the workspace's own App (D190), install it on the
// repositories the admin picks, and sign them in to it (D187). GitHub's codes come back to that port, and main hands
// each to the hub (github_app_create, github_connect), which trades them with what never reaches this computer: the
// App's keys and client secret. A trip on a workspace whose App is made starts at its install page, or its sign-in.
// It works on any hub, plain HTTP included. One at a time: a new one, or Cancel, ends the one waiting.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { GithubAppCreateOutput, GithubAppGetOutput, GithubAppManifestOutput, GithubConnectOutput, ToolInput } from "../shared/contracts";
import type { CallOutcome, HubError } from "../shared/hub";
import type { GithubAppRequest } from "../shared/ipc";
import { githubTrip, type Trip, TRIP_LINES, TRIP_MS, type TripCalls, type TripEnd, type TripReply, tripStart } from "../shared/githubTrip";

export { postPage } from "../shared/githubTrip";

/** How long the trip may take: reading GitHub's pages, picking repositories, signing in. */
export const WAIT_MS = TRIP_MS;

type Tool = "github_app_get" | "github_app_manifest" | "github_app_create" | "github_connect" | "github_app_test";
type Call = <T extends Tool>(tool: T, input: ToolInput<T>) => Promise<CallOutcome>;

const failed = (code: string, message: string, fix?: string): { ok: false; error: HubError } => ({
  ok: false,
  error: { code, message, ...(fix === undefined ? {} : { fix }) },
});

let pending: { readonly end: (end: TripEnd) => void } | undefined;

/** Stops waiting for the trip under way, if any. */
export const cancelGithubApp = (): void => pending?.end({ kind: "cancelled", line: TRIP_LINES.cancelled });

const send = (res: ServerResponse, reply: TripReply): void => {
  if ("redirect" in reply) {
    res.writeHead(302, { location: reply.redirect, "cache-control": "no-store" });
    res.end();
    return;
  }
  res.writeHead(reply.status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(reply.html);
};

/** The hub's calls the trip makes, through `call`. */
const tripCalls = (call: Call): TripCalls => ({
  manifest: async (input) => {
    const out = await call("github_app_manifest", input);
    if (!out.ok) return { ok: false, message: out.error.message };
    const m = out.output as GithubAppManifestOutput;
    return { ok: true, postTo: m.postTo, manifest: m.manifest };
  },
  create: async (code) => {
    const out = await call("github_app_create", { code });
    if (!out.ok) return { ok: false, message: out.error.message };
    const made = out.output as GithubAppCreateOutput;
    return { ok: true, app: made.app, installUrl: made.installUrl ?? `${made.app.htmlUrl}/installations/new` };
  },
  connect: async (code, verifier, redirectUri) => {
    const out = await call("github_connect", { code, redirectUri, ...(verifier === undefined ? {} : { codeVerifier: verifier }) });
    if (!out.ok) return { ok: false, message: out.error.message };
    return { ok: true, me: (out.output as GithubConnectOutput).me };
  },
});

/**
 * Runs one trip and answers with github_app_get's output once it is connected, or a failure whose code is how it ended
 * (`cancelled`, `taken`, `approval`, `timeout`, `failed`) and whose message is one plain line. `open` shows a page in
 * the browser; `call` is the hub's.
 */
export const createGithubApp = async (
  request: GithubAppRequest,
  call: Call,
  open: (url: string) => Promise<void>,
  waitMs: number = WAIT_MS,
): Promise<CallOutcome> => {
  cancelGithubApp();
  let ended: TripEnd | undefined;
  let finish: (end: TripEnd) => void = () => undefined;
  const over = new Promise<TripEnd>((resolve) => {
    finish = (e) => {
      ended ??= e;
      resolve(e);
    };
  });
  const self = { end: (e: TripEnd) => finish(e) };
  pending = self;
  const stopped = (): CallOutcome | undefined => (ended === undefined || ended.kind === "ok" ? undefined : failed(ended.kind, ended.line));
  let server: Server | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const got = await call("github_app_get", {});
    if (!got.ok) return got;
    const start = tripStart(got.output as GithubAppGetOutput, {
      name: request.name,
      ...(request.organization === undefined ? {} : { organization: request.organization }),
    });
    if (start === "done") return got;
    // Here, not at the top: importing node:http costs Electron's main process ~10 ms of every launch.
    const { createServer } = await import("node:http");
    const route: { trip?: Trip } = {};
    const listener = createServer((req: IncomingMessage, res: ServerResponse) => {
      // Under the name the request came by (its Host), which the trip checks; one that is no address at all is refused.
      const from = `http://${req.headers.host ?? ""}`;
      const url = URL.canParse(req.url ?? "/", from) ? new URL(req.url ?? "/", from) : undefined;
      if (route.trip === undefined || url === undefined) {
        send(res, { status: 404, html: "" });
        return;
      }
      route.trip.handle(req.method ?? "GET", url).then(
        (reply) => {
          send(res, reply);
        },
        () => {
          send(res, { status: 500, html: "" });
        },
      );
    });
    server = listener;
    const listening = await new Promise<{ ok: true; port: number } | { ok: false }>((resolve) => {
      listener.once("error", () => {
        resolve({ ok: false });
      });
      listener.listen(0, "127.0.0.1", () => {
        resolve({ ok: true, port: (listener.address() as AddressInfo).port });
      });
    });
    if (!listening.ok) return failed("failed", "fleetd couldn't listen on this computer for GitHub's answer.");
    const made = await githubTrip({ base: `http://127.0.0.1:${String(listening.port)}`, start, calls: tripCalls(call), done: finish });
    if (!("handle" in made)) return failed(made.kind, made.kind === "ok" ? "" : made.line);
    const early = stopped();
    if (early !== undefined) return early;
    const trip = made;
    route.trip = trip;
    self.end = (e) => {
      trip.end(e);
      finish(e);
    };
    const opened = await open(trip.url).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    if (opened !== null) return failed("failed", `The browser didn't open: ${opened}`);
    timer = setTimeout(() => self.end({ kind: "timeout", line: TRIP_LINES.timeout }), waitMs);
    const e = await over;
    if (e.kind !== "ok") return failed(e.kind, e.line);
    // The install it just made: read now, so the repositories list at once, not at the next read in ten minutes.
    await call("github_app_test", {}).catch(() => undefined);
    return await call("github_app_get", {});
  } finally {
    clearTimeout(timer);
    if (pending === self) pending = undefined;
    // The last page is sent before the server goes.
    const s = server;
    setTimeout(() => {
      s?.close();
      s?.closeIdleConnections();
    }, 500).unref();
  }
};
