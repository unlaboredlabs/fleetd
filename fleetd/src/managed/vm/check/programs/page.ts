// The page the check itself serves, for a program that fetches pages with a tool of its own. That row's machine
// gets a cable, which ends on this computer: one real fetch then goes from the program's box through its web door,
// out by its agent's command box and the machine, to the server here. It answers under an address anyone may ask
// (one that is nobody's) and under two a box must not get to: this computer's end of the cable, and a neighbour's
// address. Nothing leaves this computer, and nothing here passes the machine's packets on.
//
// A fetch tool asks for https only, so the page has a certificate, made anew for each run, and the program is
// told to trust it (./rows.ts). It needs root once, for the cable and the addresses: `sudo`, as GitHub's runners
// have it, where alone a row that fetches runs (./github.ts).
import { mkdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { NEIGHBOUR, PUBLIC } from "../reach.ts";
import { must } from "../walls.ts";

const TAP = "fleetd-page";
const [SERVER, MACHINE] = ["10.252.0.1", "10.252.0.2"];
const PORT = 8443;

export type Page = {
  /** The cable, as the machine's start takes it. A machine needs a name server named: this one answers none. */
  net: { tap: string; address: string; gateway: string; dns: string[] };
  /** The page's certificate, which whoever fetches it must trust. */
  cert: string;
  /** The page's address anyone may ask, and its addresses a web door refuses. */
  open: string;
  shut: string[];
  /** What the page at `url` says: nobody else knows it. */
  says(url: string): string;
  /** Whether the page at `url` was asked for. */
  asked(url: string): boolean;
  close(): void;
};

const run = (argv: string[], fails = true) => {
  const ran = Bun.spawnSync(argv, { stdio: ["ignore", "pipe", "pipe"] });
  if (fails && ran.exitCode !== 0) throw new Error(`${argv.slice(0, 3).join(" ")}: ${ran.stderr.toString().trim() || `exit ${ran.exitCode}`}`);
};
const root = (line: string, fails = true) => run(["sudo", "-n", "sh", "-c", line], fails);

/** Makes the cable and serves the page; `dir` is where its key lies meanwhile. */
export async function page(dir: string): Promise<Page> {
  mkdirSync(dir, { recursive: true });
  const hosts = [PUBLIC, SERVER, NEIGHBOUR];
  const [key, cert] = [join(dir, "page.key"), join(dir, "page.pem")];
  run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=the check's own page", "-addext", `subjectAltName=${hosts.map((host) => `IP:${host}`).join(",")}`, "-keyout", key, "-out", cert]);
  const close = () => root(`ip link del ${TAP}; ip addr del ${PUBLIC}/32 dev lo; ip addr del ${NEIGHBOUR}/32 dev lo`, false);
  close();
  root(`ip tuntap add dev ${TAP} mode tap user ${userInfo().username} && ip addr add ${SERVER}/30 dev ${TAP} && ip link set ${TAP} up && ip addr add ${PUBLIC}/32 dev lo && ip addr add ${NEIGHBOUR}/32 dev lo`);

  const word = crypto.randomUUID();
  const seen = new Set<string>();
  const url = (host: string) => `https://${host}:${PORT}/`;
  const says = (at: string) => `the page at ${new URL(at).host} says ${word}`;
  const server = Bun.serve({
    hostname: "0.0.0.0",
    port: PORT,
    tls: { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") },
    fetch: (request) => {
      const at = url(new URL(request.url).hostname);
      seen.add(at);
      return new Response(`<!doctype html><html><head><title>A page</title></head><body><p>${says(at)}</p></body></html>\n`, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  const made: Page = {
    net: { tap: TAP, address: `${MACHINE}/30`, gateway: SERVER, dns: [PUBLIC] },
    cert: readFileSync(cert, "utf8"),
    open: url(PUBLIC),
    shut: [SERVER, NEIGHBOUR].map(url),
    says,
    asked: (at) => seen.has(at),
    close: () => {
      void server.stop(true);
      close();
    },
  };
  try {
    // Each of them answers one who may ask, this computer: what a door refuses is there to be had.
    for (const at of [made.open, ...made.shut]) {
      const got = await fetch(at, { tls: { ca: made.cert } }).then((answer) => answer.text());
      must(got.includes(says(at)), `the page at ${at}, asked from here: ${got}`);
    }
    seen.clear();
  } catch (error) {
    made.close();
    throw error;
  }
  return made;
}
