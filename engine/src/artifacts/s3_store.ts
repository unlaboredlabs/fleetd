// Stored objects in a private bucket behind the S3 API (./store.ts).
//
// Settings, from the environment, never printed:
// - OBJECTS_ENDPOINT: the S3 endpoint, `https://<endpoint>` (only a loopback one may be http)
// - OBJECTS_BUCKET: its one private bucket
// - OBJECTS_ACCESS_KEY_ID, OBJECTS_SECRET_ACCESS_KEY: S3 credentials scoped to that bucket only
// - OBJECTS_REGION: optional, default `auto`
import { S3Client } from "bun";
import { failed, Overtaken, type Store } from "./store.ts";

/** A multipart write's part: the S3 minimum part size for every part except the last. */
export const PART_BYTES = 5 * 1024 * 1024;

type Env = Record<string, string | undefined>;

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** The client the settings describe; throws naming the first variable that is missing or wrong, never a value. */
export function clientFromEnv(env: Env): S3Client {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  let endpoint: URL;
  try {
    endpoint = new URL(need("OBJECTS_ENDPOINT"));
  } catch (error) {
    throw new Error(error instanceof TypeError ? "OBJECTS_ENDPOINT is not a URL" : (error as Error).message);
  }
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && LOOPBACK.test(endpoint.hostname))) throw new Error("OBJECTS_ENDPOINT must be https");
  return new S3Client({
    endpoint: endpoint.origin,
    bucket: need("OBJECTS_BUCKET"),
    accessKeyId: need("OBJECTS_ACCESS_KEY_ID"),
    secretAccessKey: need("OBJECTS_SECRET_ACCESS_KEY"),
    region: env.OBJECTS_REGION || "auto",
  });
}

const isMissing = (error: unknown) => {
  const e = error as { code?: string; name?: string; message?: string };
  return e?.code === "NoSuchKey" || e?.code === "NotFound" || /\b404\b|NoSuchKey/.test(String(e?.message));
};

/** How long a signed HEAD/GET address for this instance's own read lives. */
const READ_SIGN_SECONDS = 60;
/** How long a small object's read with its tag, or its write over a version, may take. */
const OVER_MS = 60_000;

/**
 * An object's uncompressed size in bytes via a signed HEAD with `Accept-Encoding: identity`; undefined when missing.
 * Bun's `S3Client.stat` sends `Accept-Encoding: gzip, deflate, br, zstd`, which may make a proxy in front of the store
 * drop `Content-Length` on compressible types such as `text/plain`, so `S3Client.stat` would report `size: 0`.
 */
export async function statSize(client: S3Client, key: string): Promise<number | undefined> {
  let res: Response;
  try {
    res = await fetch(client.presign(key, { method: "HEAD", expiresIn: READ_SIGN_SECONDS }), {
      method: "HEAD",
      headers: { "accept-encoding": "identity" },
    });
  } catch (error) {
    failed("stat", error);
  }
  await res.body?.cancel().catch(() => undefined);
  if (res.status === 404) return undefined;
  if (res.status !== 200) failed("stat", new Error(`HTTP ${res.status}`));
  const encoding = res.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") failed("stat", new Error(`content-encoding ${encoding}`));
  const len = res.headers.get("content-length");
  if (len === null || !/^\d+$/.test(len)) failed("stat", new Error("missing content-length"));
  return Number(len);
}

/**
 * Byte range `[offset, endExclusive)` of an object via a signed GET with `Accept-Encoding: identity`; undefined when
 * missing. Sending `Accept-Encoding: identity` keeps a proxy in front of the store from compressing the answer or
 * dropping `Range` on compressible types such as `text/plain`.
 */
async function sliceBytes(client: S3Client, key: string, offset: number, endExclusive: number): Promise<Uint8Array | undefined> {
  let res: Response;
  try {
    res = await fetch(client.presign(key, { method: "GET", expiresIn: READ_SIGN_SECONDS }), {
      method: "GET",
      headers: { "accept-encoding": "identity", range: `bytes=${offset}-${endExclusive - 1}` },
    });
  } catch (error) {
    failed("get", error);
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (res.status !== 206 && res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    failed("get", new Error(`HTTP ${res.status}`));
  }
  if (res.status === 206) {
    const encoding = res.headers.get("content-encoding");
    if (encoding && encoding.toLowerCase() !== "identity") {
      await res.body?.cancel().catch(() => undefined);
      failed("get", new Error(`content-encoding ${encoding}`));
    }
  }
  let body: Uint8Array;
  try {
    body = new Uint8Array(await res.arrayBuffer());
  } catch (error) {
    failed("get", error);
  }
  return res.status === 200 ? body.subarray(offset, endExclusive) : body;
}

const hmac = (key: Uint8Array | string, data: string) => new Uint8Array(new Bun.CryptoHasher("sha256", key).update(data).digest());
const sha256Hex = (data: string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * A SigV4 query-signed address for one PUT of exactly `length` bytes to `key`: the Content-Length is a signed header,
 * so the store refuses a PUT of any other size (a second one included), and it lives `seconds`. Bun's own
 * presign signs the host alone. From the same settings as the client (`clientFromEnv`), never printed.
 */
export function presignPut(env: Env, key: string, length: number, at: Date, seconds: number): string {
  clientFromEnv(env);
  const endpoint = new URL(env.OBJECTS_ENDPOINT as string);
  const region = env.OBJECTS_REGION || "auto";
  const date = amzDate(at);
  const day = date.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const path = `/${[env.OBJECTS_BUCKET as string, ...key.split("/")].map(encodeURIComponent).join("/")}`;
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${env.OBJECTS_ACCESS_KEY_ID}/${scope}`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", String(seconds)],
    ["X-Amz-SignedHeaders", "content-length;host"],
  ]
    .map(([k, v]) => `${encodeURIComponent(k as string)}=${encodeURIComponent(v as string)}`)
    .sort()
    .join("&");
  const canonical = ["PUT", path, query, `content-length:${length}`, `host:${endpoint.host}`, "", "content-length;host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256Hex(canonical)].join("\n");
  let k = hmac(`AWS4${env.OBJECTS_SECRET_ACCESS_KEY}`, day);
  for (const part of [region, "s3", "aws4_request"]) k = hmac(k, part);
  return `${endpoint.origin}${path}?${query}&X-Amz-Signature=${Buffer.from(hmac(k, toSign)).toString("hex")}`;
}

/** The store behind `client`, made from the same settings `env` holds. */
export function s3Store(client: S3Client, env: Env): Store {
  return {
    async put(key, data, type) {
      try {
        await client.write(key, data, { type });
      } catch (error) {
        failed("put", error);
      }
    },
    /** A multipart write of PART_BYTES parts, one sent while the next fills: about two are held. */
    async putStream(key, { body, failure }, type) {
      try {
        await client.write(key, new Response(body), { type, partSize: PART_BYTES, queueSize: 1 });
      } catch (error) {
        // The source's own refusal is the answer; the store's is an internal error.
        if (failure() !== undefined) throw failure();
        failed("put", error);
      }
    },
    /** The store checks the condition as it takes the object (Bun's client sends none). Any failure but `Overtaken` leaves open whether it was written. */
    async putOver(key, data, type, over) {
      const url = client.presign(key, { method: "PUT", expiresIn: READ_SIGN_SECONDS });
      const condition: Record<string, string> = over === null ? { "if-none-match": "*" } : { "if-match": over };
      let status: number;
      let tag: string | null;
      try {
        const res = await fetch(url, { method: "PUT", headers: { "content-type": type, ...condition }, body: data, redirect: "error", signal: AbortSignal.timeout(OVER_MS) });
        await res.body?.cancel().catch(() => undefined);
        status = res.status;
        tag = res.headers.get("etag");
        if ((!res.ok || !tag) && status !== 412) throw new Error(`HTTP ${status}`);
      } catch (error) {
        failed("put", error);
      }
      if (status === 412) throw new Overtaken();
      return tag as string;
    },
    async get(key) {
      try {
        return await client.file(key).bytes();
      } catch (error) {
        if (isMissing(error)) return undefined;
        failed("get", error);
      }
    },
    range: (key, from, to) => sliceBytes(client, key, from, to),
    size: (key) => statSize(client, key),
    async tagged(key) {
      const url = client.presign(key, { method: "GET", expiresIn: READ_SIGN_SECONDS });
      try {
        const res = await fetch(url, { headers: { "accept-encoding": "identity" }, signal: AbortSignal.timeout(OVER_MS) });
        const data = new Uint8Array(await res.arrayBuffer());
        if (res.status === 404 && new TextDecoder().decode(data).includes("NoSuchKey")) return undefined;
        const tag = res.headers.get("etag");
        if (res.status !== 200 || !tag) throw new Error(`HTTP ${res.status}`);
        return { data, tag };
      } catch (error) {
        failed("get", error);
      }
    },
    async tag(key) {
      const url = client.presign(key, { method: "HEAD", expiresIn: READ_SIGN_SECONDS });
      try {
        const res = await fetch(url, { method: "HEAD", headers: { "accept-encoding": "identity" }, signal: AbortSignal.timeout(OVER_MS) });
        if (res.status === 404) return undefined;
        const tag = res.headers.get("etag");
        if (res.status !== 200 || !tag) throw new Error(`HTTP ${res.status}`);
        return tag;
      } catch (error) {
        failed("get", error);
      }
    },
    async delete(key) {
      try {
        await client.delete(key);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
    async *list(prefix) {
      let continuationToken: string | undefined;
      do {
        let page: Awaited<ReturnType<S3Client["list"]>>;
        try {
          page = await client.list({ prefix, ...(continuationToken ? { continuationToken } : {}) });
        } catch (error) {
          failed("list", error);
        }
        for (const item of page.contents ?? []) {
          if (!item.key.startsWith(prefix)) continue;
          const modified = item.lastModified === undefined ? Number.NaN : Date.parse(item.lastModified);
          yield { key: item.key, bytes: item.size ?? 0, ...(Number.isNaN(modified) ? {} : { modifiedMs: modified }) };
        }
        continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (continuationToken);
    },
    /** Signed by the store, which an edge proxy in front of it never compresses as octet-stream, so its length always comes with it. */
    getAddress: (key, seconds, disposition) => client.presign(key, { method: "GET", expiresIn: seconds, contentDisposition: disposition, type: "application/octet-stream" }),
    putAddress: async (key, length, at, seconds) => presignPut(env, key, length, at, seconds),
  };
}
