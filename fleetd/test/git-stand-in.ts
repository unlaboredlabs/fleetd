// A stand-in git host for tests: git's own smart HTTP (`git http-backend`) behind a server on this machine that takes
// one Basic login, remembers every login offered to it, and can send a path on to another site. Real git talks to it,
// so what a test sees is what git itself offers where.
import { join } from "node:path";

export type StandIn = {
  /** `http://<name>:<port>`: what git's credential helpers are matched against. */
  address: string;
  /** Every login offered here, as `user:password`, in the order it came. */
  offered: string[];
  /** How many requests came at all. */
  requests: number;
  /** The password taken from now on (a renewed token). */
  take(password: string): void;
  stop(): void;
};

const BACKEND = join(Bun.spawnSync(["git", "--exec-path"]).stdout.toString().trim(), "git-http-backend");

/**
 * Serves the bare repos under `root` to `user:password` only (anyone, with no `password`). `name`: what the server is
 * called in its address (`127.0.0.1` or `localhost`, two sites to git). `redirect`: requests under that path go to
 * `to` + the rest, once they are logged in when `afterLogin`.
 */
export function standIn(o: {
  root: string;
  password?: string;
  user?: string;
  name?: "127.0.0.1" | "localhost";
  redirect?: { from: string; to: string; afterLogin?: boolean };
}): StandIn {
  let password = o.password;
  const offered: string[] = [];
  const out: StandIn = { address: "", offered, requests: 0, take: (p) => void (password = p), stop: () => server.stop(true) };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      out.requests++;
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      let login: string | undefined;
      if (auth?.startsWith("Basic ")) login = Buffer.from(auth.slice(6), "base64").toString();
      if (auth) offered.push(login ?? auth);
      const ok = password === undefined || login === `${o.user ?? "x-access-token"}:${password}`;
      const moved = o.redirect && url.pathname.startsWith(o.redirect.from) ? o.redirect : undefined;
      if (moved && !moved.afterLogin) return Response.redirect(`${moved.to}${url.pathname.slice(moved.from.length)}${url.search}`, 302);
      if (!ok) return new Response("login needed\n", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="stand-in"' } });
      if (moved) return Response.redirect(`${moved.to}${url.pathname.slice(moved.from.length)}${url.search}`, 302);
      const body = new Uint8Array(await req.arrayBuffer());
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        GIT_PROJECT_ROOT: o.root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers.get("content-type") ?? "",
        CONTENT_LENGTH: String(body.length),
        // A named user is what lets http-backend take a push.
        REMOTE_USER: "stand-in",
        REMOTE_ADDR: "127.0.0.1",
        ...(req.headers.get("content-encoding") ? { HTTP_CONTENT_ENCODING: req.headers.get("content-encoding")! } : {}),
        ...(req.headers.get("git-protocol") ? { GIT_PROTOCOL: req.headers.get("git-protocol")! } : {}),
      };
      const cgi = Bun.spawn([BACKEND], { env, stdin: body, stdout: "pipe", stderr: "ignore" });
      const raw = new Uint8Array(await new Response(cgi.stdout).arrayBuffer());
      await cgi.exited;
      let split = -1;
      for (let i = 0; i + 3 < raw.length; i++) {
        if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) {
          split = i;
          break;
        }
      }
      if (split < 0) return new Response("no answer from git\n", { status: 500 });
      const headers = new Headers();
      let status = 200;
      for (const line of new TextDecoder().decode(raw.subarray(0, split)).split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const key = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (key.toLowerCase() === "status") status = Number(value.split(" ")[0]);
        else headers.append(key, value);
      }
      return new Response(raw.subarray(split + 4), { status, headers });
    },
  });
  out.address = `http://${o.name ?? "127.0.0.1"}:${server.port}`;
  return out;
}
