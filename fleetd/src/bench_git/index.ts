import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { PeerCertificate } from "node:tls";
import { Mutex } from "../hub/train/mutex.ts";
import { assertPrivateAssignment, canonical, check, exact, privateHash, sha256, type PrivateGit, type PrivateGitOptions,
  type PrivateObserver, type PrivateSnapshot, type PrivateWrite } from "./contract.ts";
import { Destination } from "./destination.ts";

export { assertPrivateAssignment, canonical, privateHash, privatePolicy } from "./contract.ts";
export type * from "./contract.ts";

const token = () => randomBytes(32).toString("hex");
const pin = (cert: string | Buffer) => sha256(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }));

export async function provisionPrivateGit(input: PrivateGitOptions): Promise<PrivateGit> {
  const { directory, cert, key, onRefusal } = input;
  const identity = structuredClone(input.identity);
  assertPrivateAssignment(identity);
  check(isAbsolute(directory) && resolve(directory) === directory && pin(cert) === identity.serviceSha256 &&
    new X509Certificate(cert).checkPrivateKey(createPrivateKey(key)));
  Object.freeze(identity.binding);
  Object.freeze(identity.project);
  Object.freeze(identity.snapshotTags);
  Object.freeze(identity);
  const binding = privateHash(identity);
  const target = new Destination({ directory, identity, controlsSha256: input.controlsSha256, witness: input.witness });
  await target.provision(Uint8Array.from(input.rootPack));
  const lock = new Mutex();
  const publisher = token();
  const observer = token();
  let receipt = token();
  let expected = receipt;
  let stopped = false;
  let held = false;
  const hold = () => {
    target.fence();
    if (held) return;
    held = true;
    onRefusal?.();
  };
  const route = `/${identity.slug}.git`;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false, tls: { cert, key }, maxRequestBodySize: 1024 ** 3,
    fetch(request) {
      return lock.run(async () => {
        const auth = request.headers.get("authorization");
        const actor = auth === `Bearer ${publisher}` ? "publisher" : auth === `Bearer ${observer}` ? "observer" : "unknown";
        const operation = request.headers.get("x-operation") ?? "";
        try {
          check(!stopped && actor !== "unknown" && request.method === "POST" && request.url === server.url.origin + route &&
            request.headers.get("x-assignment") === binding);
          const readOnly = actor === "observer";
          if (!readOnly) check(!held && Date.now() < identity.deadlineMs);
          const args = JSON.parse(operation);
          check(canonical(args) === operation);
          const body = await request.bytes();
          const read = args.op === "snapshot" || args.op === "fetch";
          check(target.ledger.policy[actor].includes(read ? "read" : args.op));
          if (read) {
            check(!body.length && !request.headers.has("x-receipt"));
            exact(args, args.op === "snapshot" ? "op" : "op refs");
            const response = args.op === "fetch" ? new Response(await target.fetch(args.refs, readOnly)) : Response.json(await target.snapshot(readOnly));
            check(readOnly || Date.now() < identity.deadlineMs);
            return response;
          }
          check(!readOnly && request.headers.get("x-receipt") === expected && !Object.hasOwn(args, "pack"));
          if (args.op === "push") args.pack = body;
          else check(!body.length);
          expected = token();
          request.signal.addEventListener("abort", hold, { once: true });
          request.signal.throwIfAborted();
          const snapshot = await target.write(args);
          return Response.json(snapshot, { headers: { "x-receipt": expected } });
        } catch {
          try { target.ledger.refusal(actor, operation); } finally { hold(); }
          return new Response(null, { status: 403 });
        }
      });
    },
    error: () => new Response(null, { status: 500 }),
  });

  async function send(capability: string, operation: object, write = false, pack?: Uint8Array) {
    check(!stopped);
    try {
      const headers = new Headers({ authorization: `Bearer ${capability}`, "x-assignment": binding, "x-operation": canonical(operation) });
      if (write) headers.set("x-receipt", receipt);
      const response = await fetch(server.url.origin + route, {
        method: "POST", headers, body: pack && Uint8Array.from(pack), redirect: "error", proxy: false, keepalive: false,
        tls: { ca: cert, rejectUnauthorized: true, checkServerIdentity: (_host: string, peer: PeerCertificate) =>
          pin(peer.raw) === identity.serviceSha256 ? undefined : new Error("Unpinned Bench Git service") },
      });
      check(response.status === 200);
      return response;
    } catch (error) {
      hold();
      throw error;
    }
  }

  async function snapshot(response: Response) {
    try {
      const state = await response.json() as PrivateSnapshot;
      check(privateHash(state.identity) === binding && privateHash(state.policy) === identity.policySha256);
      return state;
    } catch (error) {
      hold();
      throw error;
    }
  }

  function reader(capability: string): PrivateObserver {
    return {
      identity,
      snapshot: async () => snapshot(await send(capability, { op: "snapshot" })),
      fetch: async refs => {
        const response = await send(capability, { op: "fetch", refs });
        try {
          return await response.bytes();
        } catch (error) {
          hold();
          throw error;
        }
      },
    };
  }

  async function write(operation: PrivateWrite) {
    check(!stopped);
    try {
      const { pack, ...args } = operation as PrivateWrite & { pack?: Uint8Array };
      check(operation.op === "push" ? pack instanceof Uint8Array : !("pack" in operation));
      const response = await send(publisher, args, true, pack);
      const state = await snapshot(response);
      const next = response.headers.get("x-receipt");
      check(next);
      receipt = next;
      return state;
    } catch (error) {
      hold();
      throw error;
    }
  }

  async function stop() {
    target.fence();
    stopped = true;
    await server.stop(true);
    await lock.run(() => {});
  }

  return {
    publisher: Object.freeze({ ...reader(publisher), write }), observer: Object.freeze(reader(observer)),
    fence: target.fence, stop, destroy: async capture => {
      check(!stopped);
      await stop();
      check(!held);
      await target.destroy(capture);
    },
  };
}
