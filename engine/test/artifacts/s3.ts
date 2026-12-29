// An S3 stand-in in this process: what src/artifacts/objects.ts asks of the object store (path-style PUT, GET with a range, HEAD,
// DELETE, ListObjectsV2, and a multipart upload's create, parts, complete and abort), held in a Map. It checks that a
// request is signed for its one bucket and nothing more, and logs every request (`log`) for a test to read.
// The tests, and a service they start by itself, are pointed at it through the OBJECTS_* variables (`env`).

const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { "content-type": "application/xml" } });
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** An object's ETag, as S3 makes one of a single PUT: its bytes' MD5, quoted. */
const etagOf = (bytes: Uint8Array) => `"${new Bun.CryptoHasher("md5").update(bytes).digest("hex")}"`;
const noKey = () => xml("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>", 404);

export type S3StandIn = {
  readonly url: string;
  readonly bucket: string;
  /** Every object, by key. */
  readonly objects: Map<string, { bytes: Uint8Array; type: string; modified: Date }>;
  /** Multipart uploads begun and neither completed nor aborted, by their id. */
  readonly uploads: Map<string, { key: string; type: string; parts: Map<number, Uint8Array> }>;
  /** Every request in the order it came: its method, key, the multipart step it was, and the bytes its body held. */
  readonly log: Logged[];
  /** How long a PUT (a part's too) waits before it is answered: a slow store, as S3 can be for a large file. */
  putDelayMs: number;
  /** What a single PUT of a key waits for before it is stored: a write held half-way, for a race. */
  putGate: (key: string) => Promise<void> | undefined;
  /** What a GET of a key waits for before it is answered: a read held half-way, for a race. */
  getGate: (key: string) => Promise<void> | undefined;
  /** How long a GET waits before it is answered: a store a round trip away from an instance. */
  getDelayMs: number;
  /** The same, a GET of a key (and its range, when it asks one) at a time: answers that come back out of order. `getDelayMs` unless set. */
  getDelay: (key: string, range: string | null) => number;
  /** A store that fails for now: a GET or PUT of a key this says yes to answers 500 (a store failure, not a missing key). */
  failing: (key: string) => boolean;
  /** The same for a DELETE: a delete cut off half-way. */
  failingDeletes: (key: string) => boolean;
  /** How long a DELETE waits before it is answered: a store a round trip away. */
  deleteDelayMs: number;
  /** The most DELETEs under way at once so far. */
  deletesAtOnce: number;
  /** What a service needs in its environment to use this stand-in. */
  env(): Record<string, string>;
  stop(): void;
};

export type Logged = { method: string; key: string; step?: "create" | "part" | "complete" | "abort"; bytes: number };

const hmac = (key: Uint8Array | string, data: string) => new Uint8Array(new Bun.CryptoHasher("sha256", key).update(data).digest());
const hex = (data: string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** SigV4's URI encoding: everything but A-Z a-z 0-9 - _ . ~ escaped (encodeURIComponent leaves ! ' ( ) * as they are). */
const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** A SigV4 query signature (S3's presigned URL), checked over its method, path, query and host, and its expiry. */
function presignedOk(method: string, url: URL, heads: Headers, secret: string): boolean {
  const q = url.searchParams;
  const date = q.get("X-Amz-Date") ?? "";
  const scope = (q.get("X-Amz-Credential") ?? "").split("/").slice(1);
  const [day, region, service] = scope;
  const at = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
  if (!day || !region || !service || Number.isNaN(at) || Date.now() > at + Number(q.get("X-Amz-Expires") ?? 0) * 1000) return false;
  const query = [...q.entries()]
    .filter(([k]) => k !== "X-Amz-Signature")
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .sort()
    .join("&");
  // Every header it signed, as this request carries it: a PUT of another length than signed fails here.
  const signed = (q.get("X-Amz-SignedHeaders") ?? "").split(";").filter(Boolean);
  const headers = signed.map((h) => `${h}:${h === "host" ? url.host : (heads.get(h) ?? "")}`);
  const canonical = [method, url.pathname, query, ...headers, "", signed.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope.join("/"), hex(canonical)].join("\n");
  let key = hmac(`AWS4${secret}`, day);
  for (const part of [region, service, "aws4_request"]) key = hmac(key, part);
  return Buffer.from(hmac(key, toSign)).toString("hex") === q.get("X-Amz-Signature");
}

export function s3StandIn(bucket = "fleetd-test"): S3StandIn {
  const objects = new Map<string, { bytes: Uint8Array; type: string; modified: Date }>();
  const uploads = new Map<string, { key: string; type: string; parts: Map<number, Uint8Array> }>();
  const log: Logged[] = [];
  const self = { putDelayMs: 0, getDelayMs: 0, getDelay: (_key: string, _range: string | null): number => self.getDelayMs, putGate: (_key: string): Promise<void> | undefined => undefined, getGate: (_key: string): Promise<void> | undefined => undefined, failing: (_key: string) => false, failingDeletes: (_key: string) => false, deleteDelayMs: 0, deletesAtOnce: 0 };
  let deleting = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      // A presigned address (a computer's piece of a recording) is checked as S3 checks it: its signature over this method,
      // key and the headers it signed (its Content-Length), and its time; a signed header alone is taken as signed.
      const presigned = url.searchParams.has("X-Amz-Signature");
      if (presigned ? !presignedOk(request.method, url, request.headers, "stand-in-secret") : !request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) return xml("<Error><Code>AccessDenied</Code></Error>", 403);
      const [, name, ...rest] = url.pathname.split("/");
      if (name !== bucket) return xml("<Error><Code>NoSuchBucket</Code></Error>", 404);
      const key = decodeURIComponent(rest.join("/"));
      if (key === "" && request.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const max = Number(url.searchParams.get("max-keys") ?? 1000);
        const after = url.searchParams.get("continuation-token") ?? url.searchParams.get("start-after") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = keys.slice(0, max);
        const truncated = keys.length > page.length;
        const contents = page.map((k) => `<Contents><Key>${escape(k)}</Key><LastModified>${objects.get(k)?.modified.toISOString()}</LastModified><Size>${objects.get(k)?.bytes.length ?? 0}</Size></Contents>`).join("");
        const next = truncated ? `<NextContinuationToken>${escape(page[page.length - 1] ?? "")}</NextContinuationToken>` : "";
        return xml(`<ListBucketResult><Name>${bucket}</Name><Prefix>${escape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${next}${contents}</ListBucketResult>`);
      }
      if (key === "") return xml("<Error><Code>InvalidRequest</Code></Error>", 400);
      const uploadId = url.searchParams.get("uploadId");
      if (url.searchParams.has("uploads") || uploadId !== null) return multipart(request, url, key, uploadId);
      const entry: Logged = { method: request.method, key, bytes: 0 };
      log.push(entry);
      if ((request.method === "GET" || request.method === "PUT") && self.failing(key)) return xml("<Error><Code>InternalError</Code></Error>", 500);
      if (request.method === "DELETE" && self.failingDeletes(key)) return xml("<Error><Code>InternalError</Code></Error>", 500);
      switch (request.method) {
        case "PUT": {
          if (self.putDelayMs > 0) await Bun.sleep(self.putDelayMs);
          await self.putGate(key);
          const bytes = new Uint8Array(await request.arrayBuffer());
          entry.bytes = bytes.length;
          // Its condition is checked as it is stored, not as it came.
          const [stored, match, none] = [objects.get(key), request.headers.get("if-match"), request.headers.get("if-none-match")];
          if ((match !== null && (!stored || etagOf(stored.bytes) !== match)) || (none === "*" && stored)) return xml("<Error><Code>PreconditionFailed</Code></Error>", 412);
          objects.set(key, { bytes, type: request.headers.get("content-type") ?? "application/octet-stream", modified: new Date() });
          return new Response("", { headers: { etag: etagOf(bytes) } });
        }
        case "DELETE":
          deleting++;
          self.deletesAtOnce = Math.max(self.deletesAtOnce, deleting);
          try {
            if (self.deleteDelayMs > 0) await Bun.sleep(self.deleteDelayMs);
          } finally {
            deleting--;
          }
          objects.delete(key);
          return new Response(null, { status: 204 });
        case "HEAD":
        case "GET": {
          const delay = request.method === "GET" ? self.getDelay(key, request.headers.get("range")) : 0;
          if (delay > 0) await Bun.sleep(delay);
          if (request.method === "GET") await self.getGate(key);
          const stored = objects.get(key);
          if (!stored) return request.method === "HEAD" ? new Response(null, { status: 404 }) : noKey();
          // A presigned address's response-content-type and response-content-disposition are what S3 answers it with.
          const answeredAs = presigned ? url.searchParams.get("response-content-type") : null;
          const found = answeredAs ? { ...stored, type: answeredAs } : stored;
          const named = presigned ? url.searchParams.get("response-content-disposition") : null;
          const disposition: Record<string, string> = named ? { "content-disposition": named } : {};
          // A store may compress text for a request that says it takes gzip/br/deflate/zstd, as a proxy in front of it
          // does (here text/plain from 50 bytes): HEAD then has no Content-Length (Bun's S3Client.stat reports size 0)
          // and a ranged GET loses its Range and returns a compressed 200 of the whole object. Only Accept-Encoding:
          // identity gets the raw Content-Length and byte range.
          const compressible = found.type.split(";")[0]?.trim().toLowerCase() === "text/plain" && found.bytes.length >= 50;
          const acceptsEncoding = /\b(gzip|br|deflate|zstd)\b/i.test(request.headers.get("accept-encoding") ?? "");
          if (compressible && acceptsEncoding) {
            if (request.method === "HEAD") {
              return new Response(null, { headers: { "content-type": found.type, "content-encoding": "gzip", vary: "accept-encoding" } });
            }
            return new Response(Bun.gzipSync(Buffer.from(found.bytes)), {
              status: 200,
              headers: { "content-type": found.type, "content-encoding": "gzip", vary: "accept-encoding" },
            });
          }
          const range = request.headers.get("range")?.match(/^bytes=(\d+)-(\d*)$/);
          if (range) {
            const from = Number(range[1]);
            const to = range[2] === "" ? found.bytes.length - 1 : Math.min(Number(range[2]), found.bytes.length - 1);
            if (from >= found.bytes.length) return xml("<Error><Code>InvalidRange</Code></Error>", 416);
            return new Response(found.bytes.slice(from, to + 1), {
              status: 206,
              headers: { "content-type": found.type, "content-range": `bytes ${from}-${to}/${found.bytes.length}`, ...disposition },
            });
          }
          return new Response(request.method === "HEAD" ? null : found.bytes, { headers: { "content-type": found.type, "content-length": String(found.bytes.length), etag: etagOf(found.bytes), ...disposition } });
        }
        default:
          return xml("<Error><Code>MethodNotAllowed</Code></Error>", 405);
      }
    },
  });

  async function multipart(request: Request, url: URL, key: string, uploadId: string | null): Promise<Response> {
    const noUpload = () => xml("<Error><Code>NoSuchUpload</Code></Error>", 404);
    if (request.method === "POST" && uploadId === null) {
      const id = crypto.randomUUID();
      uploads.set(id, { key, type: request.headers.get("content-type") ?? "application/octet-stream", parts: new Map() });
      log.push({ method: "POST", key, step: "create", bytes: 0 });
      return xml(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${escape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    const upload = uploadId === null ? undefined : uploads.get(uploadId);
    if (!upload || upload.key !== key) return noUpload();
    if (request.method === "PUT") {
      const entry: Logged = { method: "PUT", key, step: "part", bytes: 0 };
      log.push(entry);
      if (self.putDelayMs > 0) await Bun.sleep(self.putDelayMs);
      const bytes = new Uint8Array(await request.arrayBuffer());
      entry.bytes = bytes.length;
      const n = Number(url.searchParams.get("partNumber"));
      upload.parts.set(n, bytes);
      return new Response("", { headers: { etag: `"part-${n}"` } });
    }
    if (request.method === "POST") {
      log.push({ method: "POST", key, step: "complete", bytes: 0 });
      const asked = [...(await request.text()).matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
      const parts = asked.map((n) => upload.parts.get(n));
      if (parts.some((p) => p === undefined)) return xml("<Error><Code>InvalidPart</Code></Error>", 400);
      const bytes = new Uint8Array(Buffer.concat(parts as Uint8Array[]));
      uploads.delete(uploadId as string);
      objects.set(key, { bytes, type: upload.type, modified: new Date() });
      return xml(`<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${escape(key)}</Key><ETag>"stand-in"</ETag></CompleteMultipartUploadResult>`);
    }
    if (request.method === "DELETE") {
      log.push({ method: "DELETE", key, step: "abort", bytes: 0 });
      uploads.delete(uploadId as string);
      return new Response(null, { status: 204 });
    }
    return xml("<Error><Code>MethodNotAllowed</Code></Error>", 405);
  }

  const url = `http://127.0.0.1:${server.port}`;
  return Object.assign(self, {
    url,
    bucket,
    objects,
    uploads,
    log,
    env: () => ({ OBJECTS_ENDPOINT: url, OBJECTS_BUCKET: bucket, OBJECTS_ACCESS_KEY_ID: "stand-in", OBJECTS_SECRET_ACCESS_KEY: "stand-in-secret" }),
    stop: () => server.stop(true),
  });
}
