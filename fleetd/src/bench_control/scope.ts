import { X509Certificate } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { connect, createServer as createTLSServer } from "node:tls";
import { isDeepStrictEqual as same } from "node:util";
import { assertPrivateAssignment, check, digest, sha256, type PrivateAssignment, type PrivateRefs, type PrivateWrite } from "../bench_git/contract.ts";
import type { CheckoutCheck } from "../bench_witness/index.ts";
import type { BenchSeal } from "../hub/train/bench.ts";
import type { Change } from "../shared/contracts.ts";
import type { Scope } from "./authority.ts";
import { encodePack, unpack, type Pack } from "./gate.ts";
import { certificateRefused, checking, Refusal } from "./refusal.ts";
import { checkLeaf, localLeaf, privateLink, rootCertificate, type PrivateTLS } from "./tls.ts";

export type Open = (identity: PrivateAssignment, signal: AbortSignal) => Promise<Scope>;
type Write = Exclude<PrivateWrite, { op: "push" }> | (Omit<Extract<PrivateWrite, { op: "push" }>, "pack"> & { pack: Pack });
const limit = 43 << 20;
const refused = () => new Error("Bench scope unavailable");

export function assertScope({ publisher, supervisor }: Scope, identity: PrivateAssignment) {
  check(same(publisher.identity, identity) && !supervisor.signal.aborted && [publisher.snapshot, publisher.fetch, publisher.write,
    supervisor.acknowledge, supervisor.verify, supervisor.witness, supervisor.record, supervisor.reviewFile, supervisor.reconcile,
    supervisor.canRepair, supervisor.nextSubmission, supervisor.requestRetirement, supervisor.cancel].every(method => typeof method === "function"));
}

function send(socket: Socket, frame: unknown[]) {
  const line = JSON.stringify(frame);
  check(socket.writable && socket.writableLength <= limit && Buffer.byteLength(line) <= limit);
  socket.write(line + "\n");
}

function receive(socket: Socket, handle: (frame: unknown[]) => void, close: () => void) {
  let parts: Buffer[] = [];
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  socket.on("error", close).on("end", close).on("close", close).on("data", (chunk: Buffer) => {
    try {
      while (chunk.length && !socket.destroyed) {
        const end = chunk.indexOf(10);
        const part = end < 0 ? chunk : chunk.subarray(0, end);
        size += part.length;
        check(size <= limit);
        parts.push(part);
        if (end < 0) return;
        const line = decoder.decode(Buffer.concat(parts));
        parts = [];
        size = 0;
        const frame = JSON.parse(line);
        check(Array.isArray(frame) && JSON.stringify(frame) === line);
        handle(frame);
        chunk = chunk.subarray(end + 1);
      }
    } catch { close(); }
  });
}

function checkPath(path: string) {
  check(isAbsolute(path) && !path.includes("\0") && Buffer.byteLength(path) <= 103);
}

export async function openBenchScope(path: string, identity: PrivateAssignment, signal: AbortSignal): Promise<Scope> {
  checkPath(path);
  const file = lstatSync(path);
  check(file.isSocket() && file.uid === process.geteuid!() && (file.mode & 0o777) === 0o600);
  assertPrivateAssignment(identity);
  check(!signal.aborted && identity.deadlineMs > Date.now());
  return openPeer(createConnection(path), identity, signal);
}

async function openPeer(socket: Socket, identity: PrivateAssignment, signal: AbortSignal): Promise<Scope> {
  const stop = new AbortController();
  let seq = 0;
  const pending = new Map<number, PromiseWithResolvers<unknown>>();
  function cancel() {
    if (stop.signal.aborted) return;
    stop.abort();
    socket.destroy();
    for (const wait of pending.values()) wait.reject(refused());
    pending.clear();
  }
  receive(socket, ([id, value, ...extra]) => {
    check(typeof id === "number" && !extra.length);
    const wait = pending.get(id);
    check(wait);
    pending.delete(id);
    wait.resolve(value);
  }, cancel);
  function call<T>(op: string, ...args: unknown[]): Promise<T> {
    if (stop.signal.aborted) return Promise.reject(refused());
    const wait = Promise.withResolvers<unknown>();
    pending.set(++seq, wait);
    try { send(socket, [seq, op, ...args]); }
    catch { cancel(); }
    return wait.promise as Promise<T>;
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const approved = await call<PrivateAssignment>("open", identity);
    check(!stop.signal.aborted && same(identity, approved));
    return {
      publisher: {
        identity: approved,
        snapshot: () => call("snapshot"),
        fetch: async refs => unpack(await call<Pack>("fetch", refs)),
        write: async operation => call("write", operation.op === "push" ? { ...operation, pack: encodePack(operation.pack) } : operation),
      },
      supervisor: {
        signal: stop.signal, cancel,
        verify: (assignment, seal) => seal === undefined ? call("verify", assignment) : call("verify", assignment, seal),
        witness: (assignment, key) => call("witness", assignment, key),
        record: row => call("record", row),
        reviewFile: (head, file) => call("reviewFile", head, file),
        acknowledge: row => call("acknowledge", row),
        reconcile: (id, checks) => call("reconcile", id, checks),
        canRepair: change => call("canRepair", change),
        nextSubmission: change => call("nextSubmission", change),
        requestRetirement: change => call("requestRetirement", change),
      },
    };
  } catch { cancel(); throw refused(); }
  finally { signal.removeEventListener("abort", cancel); }
}

function servePeer(socket: Socket, open: Open) {
  const stop = new AbortController();
  let scope: Scope | undefined;
  let seq = 0;
  let active = 0;
  let retiring = false;
  let accepted = false;
  function close() {
    socket.destroy();
    if (accepted || stop.signal.aborted) return;
    stop.abort();
    if (!scope?.supervisor?.signal?.aborted) scope?.supervisor?.cancel?.();
  }

  async function dispatch(frame: unknown[]) {
    const [id, op, first, second] = frame;
    check(!retiring && !stop.signal.aborted && id === ++seq && ++active <= 32);
    if (id === 1) {
      check(op === "open" && frame.length === 3);
      const identity = first as PrivateAssignment;
      assertPrivateAssignment(identity);
      check(identity.deadlineMs > Date.now());
      scope = await open(structuredClone(identity), stop.signal);
      if (stop.signal.aborted) scope.supervisor.cancel();
      check(!stop.signal.aborted && identity.deadlineMs > Date.now());
      assertScope(scope, identity);
      scope.supervisor.signal.addEventListener("abort", close, { once: true });
      return identity;
    }
    check(scope && Date.now() < scope.publisher.identity.deadlineMs);
    const { publisher, supervisor } = scope;
    if (op === "snapshot") check(frame.length === 2);
    else if (op === "witness" || op === "reviewFile" || op === "reconcile") check(frame.length === 4);
    else check(frame.length === 3 || op === "verify" && frame.length === 4);
    if (op === "verify" || op === "witness") check(same(first, publisher.identity));
    else if (op !== "snapshot" && op !== "reviewFile" && op !== "reconcile") check(first && typeof first === "object" && !Array.isArray(first));
    switch (op) {
      case "snapshot": return publisher.snapshot();
      case "fetch": return encodePack(await publisher.fetch(first as PrivateRefs));
      case "write": {
        const operation = first as Write;
        check(["push", "open", "merge"].includes(operation.op));
        return publisher.write(operation.op === "push" ? { ...operation, pack: unpack(operation.pack) } : operation);
      }
      case "verify": return supervisor.verify(publisher.identity, second as BenchSeal | undefined);
      case "witness": {
        const key = second as { dispatchId: string } | { callId: string };
        check(Object.keys(key).length === 1 && typeof ("dispatchId" in key ? key.dispatchId : key.callId) === "string");
        return supervisor.witness(publisher.identity, key);
      }
      case "record": return supervisor.record(first as Record<string, unknown>);
      case "reviewFile":
        check(typeof first === "string" && typeof second === "string");
        return supervisor.reviewFile(first, second);
      case "acknowledge": return supervisor.acknowledge(first as Record<string, unknown>);
      case "reconcile":
        check(typeof first === "string" && Array.isArray(second));
        return supervisor.reconcile(first, second as CheckoutCheck[]);
      case "canRepair": return supervisor.canRepair(first as Change);
      case "nextSubmission": return supervisor.nextSubmission(first as Change);
      case "requestRetirement":
        check(active === 1);
        retiring = true;
        check(await supervisor.requestRetirement(first as Change) === true);
        accepted = true;
        supervisor.signal.removeEventListener("abort", close);
        return true;
      default: throw refused();
    }
  }
  receive(socket, frame => {
    void dispatch(frame).then(value => {
      active--;
      send(socket, value === undefined ? [frame[0]] : [frame[0], value]);
      if (accepted) socket.end();
    }).catch(close);
  }, close);
  return close;
}

export async function serveBenchScope(path: string, open: Open) {
  checkPath(path);
  const directory = lstatSync(dirname(path));
  check(directory.isDirectory() && directory.uid === process.geteuid!() && (directory.mode & 0o777) === 0o700 &&
    !lstatSync(path, { throwIfNoEntry: false }));
  let peer: (() => void) | undefined;
  const server = createServer(socket => {
    if (peer) return socket.destroy();
    peer = servePeer(socket, open);
    server.close();
  });
  function close() {
    if (server.listening) server.close();
    peer?.();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.on("error", () => { close(); reject(refused()); });
      server.listen(path, resolve);
    });
    chmodSync(path, 0o600);
    return { close };
  } catch { close(); throw refused(); }
}

const scopeName = "scope.qa.bench.invalid";

export function benchScopeTLS(config: PrivateTLS, serverSha256: string, expiresMs: number): Open {
  const link = privateLink(config.address, 8444);
  const root = rootCertificate(config);
  const { leaf, expires } = localLeaf(config, root, expiresMs);
  check(sha256(leaf.raw) === config.clientSha256 && digest(serverSha256) && serverSha256 !== config.clientSha256);
  return async (identity, signal) => {
    assertPrivateAssignment(identity);
    check(!signal.aborted);
    if (Date.now() >= expires || expires > identity.deadlineMs) throw new Refusal("deadline_too_close");
    const socket = connect({ ...link, servername: scopeName, ca: root.toString(), cert: leaf.toString(), key: config.key,
      rejectUnauthorized: true });
    const cancel = () => socket.destroy();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", resolve)
          .once("error", error => reject(certificateRefused(error) ? new Refusal("scope_certificate") : refused()))
          .once("close", () => reject(refused()));
      });
      await checking("scope_certificate", () => {
        const peer = new X509Certificate(socket.getPeerCertificate().raw);
        check(socket.authorized && sha256(peer.raw) === serverSha256);
        checkLeaf(peer, root, identity.deadlineMs, scopeName);
      });
      socket.setKeepAlive(true, 10000);
      return openPeer(socket, identity, signal);
    } catch (error) { cancel(); throw error instanceof Refusal ? error : refused(); }
    finally { signal.removeEventListener("abort", cancel); }
  };
}

export async function serveBenchScopeTLS(config: PrivateTLS & { deadlineMs: number }, open: Open) {
  const link = privateLink(config.address, 8444);
  const root = rootCertificate(config);
  const { deadlineMs, clientSha256 } = config;
  const { leaf, expires } = localLeaf(config, root, deadlineMs, scopeName);
  check(Number.isSafeInteger(deadlineMs) && digest(clientSha256) && expires - Date.now() <= 2147483647);
  let peer: (() => void) | undefined;
  let closed = false;
  const server = createTLSServer({ ca: root.toString(), cert: leaf.toString(), key: config.key,
    requestCert: true, rejectUnauthorized: true, handshakeTimeout: 10000 }, socket => {
    try {
      const client = new X509Certificate(socket.getPeerCertificate().raw);
      check(!closed && !peer && socket.authorized && sha256(client.raw) === clientSha256);
      const clientExpires = checkLeaf(client, root, deadlineMs);
      socket.setKeepAlive(true, 10000);
      socket.once("close", () => clearTimeout(deadline));
      peer = servePeer(socket, (identity, signal) => {
        check(Math.max(expires, clientExpires) <= identity.deadlineMs && identity.deadlineMs <= deadlineMs);
        return open(identity, signal);
      });
      server.close();
    } catch { socket.destroy(); }
  });
  const deadline = setTimeout(close, expires - Date.now());
  deadline.unref();
  function close() {
    closed = true;
    clearTimeout(deadline);
    if (server.listening) server.close();
    peer?.();
  }
  await new Promise<void>((resolve, reject) => {
    server.on("error", () => { close(); reject(refused()); });
    server.listen(link, resolve);
  });
  return { close };
}
