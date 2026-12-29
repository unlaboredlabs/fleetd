// GitHub's job logs as it really answers them: the API has no log in its answer, only a 302 to a signed address on
// another host that works for a minute, and that host serves the text to whoever holds the address. Two servers here.
import type { Service } from "../../src/area.ts";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { Conditional, Github, Tally } from "../../src/github/client.ts";
import type { Open } from "../../src/train/github.ts";

/** The token the train calls GitHub with, and the signature in a log's address: neither may turn up elsewhere. */
export const TOKEN = "ghs_only_for_the_api";
export const SIGNATURE = "sig-only-for-the-log";

export type Logs = {
  /** GitHub as the team's App, for `trainGithub` and `afterMergeGithub`. */
  open: Open;
  /** Each request the logs' host got: its path and every header. */
  stored: { path: string; headers: Record<string, string> }[];
  /** The `authorization` each request to the API had. */
  asked: (string | null)[];
  /** Lets `service` reach the logs' host, which is on loopback. */
  reach(service: Service): void;
  stop(): void;
};

/** `log`: a job's text, or the answer of either host in its place. */
export function logs(clock: { now(): number }, log: (team: string, job: number) => string | { api: () => Response } | { host: () => Response }): Logs {
  const stored: Logs["stored"] = [];
  const asked: Logs["asked"] = [];
  const host = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      stored.push({ path: url.pathname, headers: Object.fromEntries(request.headers) });
      const [, team, job] = url.pathname.split("/");
      if (url.searchParams.get("sig") !== SIGNATURE) return new Response("<Error><Code>AuthenticationFailed</Code></Error>", { status: 403 });
      const said = log(team!, Number(job));
      return typeof said === "string" ? new Response(`\ufeff${said}`, { headers: { "content-type": "text/plain" } }) : "host" in said ? said.host() : new Response(null, { status: 404 });
    },
  });
  const api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      asked.push(auth);
      const job = /^\/([^/]+)\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname);
      if (auth !== `Bearer ${TOKEN}` || !job) return Response.json({ message: "Not Found" }, { status: 404 });
      const said = log(job[1]!, Number(job[2]));
      if (typeof said !== "string" && "api" in said) return said.api();
      return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${host.port}/${job[1]}/${job[2]}?sig=${SIGNATURE}` } });
    },
  });
  return {
    stored,
    asked,
    open: async (_service, team) => ({
      github: new Github({ api: `http://127.0.0.1:${api.port}/${team}`, web: "" }, { clock, sleep: async () => {}, team, kept: new Conditional(), tally: new Tally(() => {}) }),
      auth: { bearer: TOKEN },
    }),
    reach: (service) => void (fetchSeam(service).allow = (address) => address === "127.0.0.1"),
    stop: () => void [api.stop(true), host.stop(true)],
  };
}
