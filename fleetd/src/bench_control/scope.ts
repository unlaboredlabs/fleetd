import { chmodSync, lstatSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { assertPrivateAssignment, check, type PrivateAssignment, type PrivateRefs, type PrivateWrite } from "../bench_git/contract.ts";
import type { CheckoutCheck } from "../bench_witness/index.ts";
import type { BenchSeal } from "../hub/train/bench.ts";
import type { Change } from "../shared/contracts.ts";
import type { Scope } from "./authority.ts";
import { encodePack, unpack, type Pack } from "./gate.ts";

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
  const socket = createConnection(path);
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
