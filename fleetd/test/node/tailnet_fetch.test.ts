// HTTP over a connection the team's gateway gives (src/node/sandbox/tailnet_fetch.ts): a local stand-in server, dialled
// in place of the gateway, over plain HTTP and over TLS with a throwaway certificate; no tailnet, no network.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { dialFetch } from "../../src/node/sandbox/tailnet_fetch.ts";
import { tempHome } from "../helpers.ts";

const home = tempHome();
afterAll(() => home.done());

const to = (port: number, dialed: string[]) => async (host: string, p: number) => {
  dialed.push(`${host}:${p}`);
  return await new Promise<Duplex>((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => resolve(s)).once("error", reject);
  });
};

test("https goes over TLS on top of the dial, checking the endpoint's certificate", async () => {
  const key = join(home.dir, "key.pem");
  const cert = join(home.dir, "cert.pem");
  const made = Bun.spawnSync(
    ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=devbox.tail1234.ts.net", "-addext", "subjectAltName=DNS:devbox.tail1234.ts.net"],
    { stderr: "ignore", stdout: "ignore" },
  );
  if (made.exitCode !== 0) return console.log("no openssl here: TLS over the dial isn't tried");
  const srv = Bun.serve({ port: 0, tls: { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") }, fetch: () => new Response("secure") });
  const dialed: string[] = [];
  try {
    const trusted = dialFetch(to(srv.port!, dialed), { ca: readFileSync(cert, "utf8") });
    expect(await (await trusted("https://devbox.tail1234.ts.net/")).text()).toBe("secure");
    expect(dialed).toEqual(["devbox.tail1234.ts.net:443"]);
    // Another name than the certificate's, or a CA nobody trusts, is refused.
    await expect(trusted("https://other.tail1234.ts.net/")).rejects.toThrow();
    await expect(dialFetch(to(srv.port!, dialed))("https://devbox.tail1234.ts.net/")).rejects.toThrow();
  } finally {
    srv.stop(true);
  }
});
