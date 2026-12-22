import { mkdtempSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, exact, sha256 } from "../bench_git/contract.ts";
import type { Listen } from "../hub/api/hub.ts";
import type { Approval, ObservationTLS } from "./authority.ts";
import { serveBenchControl } from "./index.ts";
import { Refusal } from "./refusal.ts";
import { benchScopeTLS } from "./scope.ts";
import { localLeaf, rootCertificate, type Leaf } from "./tls.ts";

type Origins = {
  trial: { origin: string; evidence: { origin: string } };
  issuer: { url: string };
  integrity: { relay: { origin: string } };
};
type Guest = Origins & {
  listen: Listen; approval: Approval; bootstrap: string; tls: Leaf; observation: ObservationTLS;
  scope: { address: string; serverSha256: string };
};

export function fixedHub({ trial, issuer, integrity }: Origins) {
  exact(trial, "origin evidence");
  exact(trial.evidence, "origin");
  exact(issuer, "url");
  exact(integrity, "relay");
  exact(integrity.relay, "origin");
  const issue = new URL(issuer.url).origin;
  const origins = [trial.origin, trial.evidence.origin, issue, integrity.relay.origin];
  check(issuer.url === `${issue}/bench/v1/issue` && new Set(origins).size === 4 && origins.every(origin =>
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]+$/.test(origin) && new URL(origin).origin === origin));
  return trial.origin;
}

export function startGuest(config: Guest, report?: (line: string) => void) {
  exact(config, "trial issuer integrity listen approval bootstrap tls observation scope");
  const origin = fixedHub(config);
  const { listen, approval, bootstrap, tls, observation, scope } = config;
  exact(tls, "cert key");
  exact(observation, "address ca caSha256 cert key clientSha256");
  exact(scope, "address serverSha256");
  check(isIPv4(listen.host) && Number.isInteger(listen.port) && listen.port > 0 && listen.port <= 65535);
  const { expiresMs } = approval.expectation;
  check(typeof expiresMs === "number" && Number.isSafeInteger(expiresMs));
  const { leaf, expires } = localLeaf(tls, rootCertificate(observation), expiresMs, new URL(origin).hostname);
  check(sha256(leaf.raw) !== observation.clientSha256 && sha256(leaf.raw) !== scope.serverSha256);
  const connect = benchScopeTLS({ ...observation, address: scope.address }, scope.serverSha256, expiresMs);
  const directory = mkdtempSync(join(tmpdir(), "bench-control-"));
  const clean = () => rmSync(directory, { recursive: true, force: true });
  try {
    const control = serveBenchControl({ home: join(directory, "hub"), origin, listen, tls, approval, bootstrap, observation, report,
      open(identity, signal) {
        if (Date.now() >= expires || expires > identity.deadlineMs) throw new Refusal("deadline_too_close");
        return connect(identity, signal);
      },
    });
    return { cancel: control.cancel, stopped: control.stopped.then(() => control.successful).finally(clean) };
  } catch (error) { clean(); throw error; }
}

if (import.meta.main) {
  const status = console.log.bind(console);
  const fail = console.error.bind(console);
  console.log = console.info = console.warn = console.error = console.debug = () => {};
  try {
    process.umask(0o077);
    check(process.argv.length === 2);
    const guest = startGuest(JSON.parse(await Bun.stdin.text()), status);
    process.once("SIGINT", guest.cancel);
    process.once("SIGTERM", guest.cancel);
    status("ready");
    const released = await guest.stopped;
    status("stopped");
    process.exit(released ? 0 : 1);
  } catch (error) {
    if (error instanceof Refusal) status(`${new Date().toISOString()} start refused: ${error.code}`);
    fail("Bench controller unavailable");
    process.exit(1);
  }
}
