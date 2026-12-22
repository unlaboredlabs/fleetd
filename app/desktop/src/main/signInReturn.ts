// Where a sign-in to a connected service ends (Connections' Sign in, Connect Google): on this computer. The app names
// an address of its own on 127.0.0.1 when it starts the sign-in (mcp_oauth_start, google_connect: returnTo); the
// workspace's return page sends the browser on to it with what the service gave, and main tells the workspace so with
// this device's key (oauth_finish). The workspace finishes a sign-in only for the device that started it, so a
// browser on any other computer ends nowhere. And the browser itself opens the sign-in through an address of the
// app's, good once, which marks it with a cookie for this sign-in alone and goes on to the service: only a browser so
// marked finishes it, so another one on this computer doesn't. One port for every sign-in under way, each with a path of
// its own, good once; it closes with the last of them.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { OauthFinishOutput, ToolInput } from "../shared/contracts";
import type { CallOutcome } from "../shared/hub";
import { landing } from "./loopback";

/** How long an address waits for its browser: the workspace's 15 minutes for a sign-in, and the trip back. */
export const WAIT_MS = 16 * 60_000;

type Call = (tool: "oauth_finish", input: ToolInput<"oauth_finish">) => Promise<CallOutcome>;

const COOKIE = "fleetd_sign_in";

/** By the path its browser ends on; `mark` is its cookie's value, which the browser that opened it holds. */
const waiting = new Map<string, { readonly call: Call; readonly timer: ReturnType<typeof setTimeout>; readonly mark: string; readonly waitMs: number }>();
/** By the path the browser opens first, good once: the sign-in it is for, and the service's page it goes on to. */
const starts = new Map<string, { readonly path: string; readonly url: string }>();
let listening: Promise<{ server: Server; port: number } | undefined> | undefined;

const send = (res: ServerResponse, status: number, html: string): void => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end(html);
};

/** Closes the port once nothing waits on it. */
const rest = (): void => {
  if (waiting.size > 0 || listening === undefined) return;
  const was = listening;
  listening = undefined;
  void was.then((l) => {
    l?.server.close();
    l?.server.closeIdleConnections();
  });
};

const forget = (path: string): void => {
  const w = waiting.get(path);
  if (w === undefined) return;
  clearTimeout(w.timer);
  waiting.delete(path);
  for (const [start, s] of starts) if (s.path === path) starts.delete(start);
};

const answer = (req: IncomingMessage, res: ServerResponse): void => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const start = req.method === "GET" ? starts.get(url.pathname) : undefined;
  const opening = start === undefined ? undefined : waiting.get(start.path);
  if (start !== undefined && opening !== undefined) {
    starts.delete(url.pathname);
    const cookie = `${COOKIE}=${opening.mark}; Path=${start.path}; Max-Age=${String(Math.ceil(opening.waitMs / 1000))}; HttpOnly; SameSite=Lax`;
    res.writeHead(302, { location: start.url, "set-cookie": cookie, "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end();
    return;
  }
  const w = req.method === "GET" && url.searchParams.has("state") ? waiting.get(url.pathname) : undefined;
  if (w === undefined) {
    send(res, 404, landing("Nothing here", "This address is fleetd's, for a sign-in it started. Go back to fleetd and sign in again."));
    return;
  }
  // Not the browser that opened it: nothing is finished, and the one that did still can.
  const marks = (req.headers.cookie ?? "").split(";").map((c) => c.trim());
  if (!marks.includes(`${COOKIE}=${w.mark}`)) {
    send(res, 403, landing("Not signed in", "This sign-in was started in another browser. Start it again from fleetd."));
    return;
  }
  forget(url.pathname);
  void w
    .call("oauth_finish", { returned: url.search })
    .then(
      (out): [string, string] => {
        if (!out.ok) return ["Not signed in", `${out.error.message} Go back to fleetd to try again.`];
        const said = out.output as OauthFinishOutput;
        return [said.title, said.text];
      },
      (): [string, string] => ["Not signed in", "fleetd couldn't reach the workspace. Go back to fleetd to try again."],
    )
    .then(([title, line]) => {
      send(res, 200, landing(title, line));
      rest();
    });
};

const listen = async (): Promise<{ server: Server; port: number } | undefined> => {
  // Here, not at the top: importing node:http costs Electron's main process ~10 ms of every launch.
  const { createServer } = await import("node:http");
  const server = createServer(answer);
  return new Promise((resolve) => {
    server.once("error", () => resolve(undefined));
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
};

/**
 * An address of this app's for one sign-in's browser to end on, `http://127.0.0.1:<port>/<path>`; `call` is the
 * workspace's that starts it. None when this computer lets nothing listen on 127.0.0.1.
 */
export const signInReturn = async (call: Call, waitMs: number = WAIT_MS): Promise<string | null> => {
  listening ??= listen();
  const mine = listening;
  const l = await mine;
  // The port closed while this waited for it, as the last sign-in before this one ended: a new one.
  if (listening !== mine) return signInReturn(call, waitMs);
  if (l === undefined) {
    listening = undefined;
    return null;
  }
  const path = `/r/${randomBytes(16).toString("base64url")}`;
  const timer = setTimeout(() => {
    forget(path);
    rest();
  }, waitMs);
  timer.unref();
  waiting.set(path, { call, timer, mark: randomBytes(16).toString("base64url"), waitMs });
  return `http://127.0.0.1:${String(l.port)}${path}`;
};

/**
 * The address to open in the browser for the sign-in that ends on `returnTo`: this app's, good once, which marks that
 * browser as the sign-in's and goes on to `url`, the service's page. None once the sign-in is over.
 */
export const signInStart = (returnTo: string, url: string): string | null => {
  const at = URL.canParse(returnTo) ? new URL(returnTo) : undefined;
  if (at === undefined || !waiting.has(at.pathname)) return null;
  const start = `/s/${randomBytes(16).toString("base64url")}`;
  starts.set(start, { path: at.pathname, url });
  return `${at.origin}${start}`;
};

/** Stops every sign-in's wait and closes the port. */
export const closeSignInReturns = (): void => {
  for (const path of [...waiting.keys()]) forget(path);
  rest();
};
