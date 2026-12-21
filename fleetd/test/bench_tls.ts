import { spyOn } from "bun:test";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as tls from "../src/bench_control/tls.ts";
import { sha256 } from "../src/bench_git/contract.ts";
import { tempHome } from "./helpers.ts";
import { listenPort } from "./ports.ts";

export const origins = {
  trial: { origin: "https://hub.bench.invalid", evidence: { origin: "https://evidence.bench.invalid" } },
  issuer: { url: "https://issuer.bench.invalid/bench/v1/issue" }, integrity: { relay: { origin: "https://relay.bench.invalid" } },
};

export function certificates(deadlineMs: number) {
  const home = tempHome();
  function run(...args: string[]) {
    const result = Bun.spawnSync(["openssl", ...args], { cwd: home.dir });
    if (result.exitCode) throw new Error("Could not create fixture certificate");
  }
  const read = (file: string) => readFileSync(join(home.dir, file), "utf8");
  const pin = (cert: string) => sha256(new X509Certificate(cert).raw);
  function leaf(name: string) {
    run("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", `/CN=${name}`,
      "-addext", `subjectAltName=DNS:${name}${name === "hub.bench.invalid" ? ",IP:127.0.0.1" : ""}`, "-out", "request", "-keyout", "key");
    run("x509", "-req", "-in", "request", "-CA", "ca", "-CAkey", "root", "-days", "1", "-copy_extensions", "copy", "-out", "cert");
    return { cert: read("cert"), key: read("key") };
  }
  try {
    run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=devbox",
      "-addext", "basicConstraints=critical,CA:TRUE", "-out", "ca", "-keyout", "root");
    const ca = read("ca");
    const client = leaf("client.qa.bench.invalid");
    const server = leaf("scope.qa.bench.invalid");
    const pins = { ca, caSha256: pin(ca), clientSha256: pin(client.cert) };
    const observation = { ...pins, ...client, address: "observer.bench.example:8443" };
    const scope = { address: "scope.bench.example:8444", serverSha256: pin(server.cert) };
    const listen = { host: "127.0.0.1", port: listenPort() };
    return { guest: { ...origins, listen, observation, scope, tls: leaf("hub.bench.invalid") },
      observer: leaf("observe.qa.bench.invalid"), owner: { ...pins, ...server, deadlineMs, address: "127.0.0.1:8444" } };
  } finally { home.done(); }
}

export function loopback() {
  const scope = listenPort();
  const observer = listenPort();
  const parse = tls.privateLink;
  const mock = spyOn(tls, "privateLink").mockImplementation((address, port) => {
    parse(address, port);
    return { host: "127.0.0.1", port: port === 8444 ? scope : observer };
  });
  return { observer, scope, close: () => mock.mockRestore() };
}
