// A fetch of an address a person typed (a skill's source, an MCP server's sign-in, a push relay), made by a
// service many teams share. A hub on a person's own machine fetches such addresses as it finds them: that reaches only
// what they could reach anyway. Here it could reach what only the service itself may, so:
//
// - only http and https, with no user name or password in the address;
// - every address the name resolves to must be a public one (`refused`), checked inside the connection's own lookup,
//   so the connection goes to the address checked and the name is never resolved a second time;
// - a redirect is followed only as asked (none, within the first origin, or anywhere), each hop checked again, at
//   most 9, and only a few plain headers (`TO_ANY_ORIGIN`) follow to another origin, never a key or cookie;
// - the whole exchange has a deadline and the body a size cap;
// - never the service's own public names (`<BASE_DOMAIN>` and every name under it, `fleetd.sh` and every name under
//   it), on any hop: a request to them would come from the service itself, so a limit per address would count every
//   team's typed addresses as one client. The one a caller is meant to reach (the default push relay) it names in
//   `reach`;
// - a team has at most FETCHES_PER_TEAM of them in flight per instance; the rest wait their turn.
//
// Every caller that fetches a typed address uses this one function (the MCP servers' area too).
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { perInstance, type Service } from "../area.ts";
import { serviceLabel } from "../plugs/words.ts";
import { publicDns, tsName } from "../tailnet/public_dns.ts";
import { TurnsBy } from "./turns.ts";

export type Guarded = {
  /** Whose fetch it is: the team the call, job or socket runs for. */
  team: string;
  /** A host under fleetd's own names this caller is meant to reach (the default push relay); every other is refused. */
  reach?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** `none` (default): a redirect is the answer. `same-origin`: followed within the first address's origin. `any`: followed anywhere. */
  redirect?: "none" | "same-origin" | "any";
  /** The whole exchange, the body included; default 20 s. */
  timeoutMs?: number;
  /** The body at most; default 1 MiB. */
  maxBytes?: number;
  /** Optional separate per-team slot lane (e.g. short approval checks don't wait behind long model streams). */
  lane?: string;
  /** The caller already holds a turn of its own for the call (such as an added model endpoint's probe or relay). */
  ownTurn?: boolean;
  /** Optional cancellation signal covering both slot queueing and the exchange itself. */
  signal?: AbortSignal;
};

export type Fetched = { status: number; headers: Headers; url: string; body: Uint8Array };

export type Refusal = "scheme" | "address" | "own" | "redirect" | "too_large" | "timeout" | "unreachable";

export class FetchRefused extends Error {
  constructor(
    readonly reason: Refusal,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "FetchRefused";
  }
}

/** What a test sets on its own instance to reach stand-ins on loopback: never set in a served instance. */
export type FetchSeam = { resolve?: (host: string) => Promise<string[]>; allow?: (address: string) => boolean; ca?: string };
export const fetchSeam = perInstance((): FetchSeam => ({}));

const MAX_HOPS = 9;
/** A team's fetches in flight at once on an instance. */
export const FETCHES_PER_TEAM = 4;
const inFlight = perInstance(() => new TurnsBy(FETCHES_PER_TEAM));

/** Names that are fleetd's own besides the base domain's: its site, installer and push relay. */
const FLEETD_NAMES = ["fleetd.sh"];

/** Whether `host` is one of the service's own public names: the base domain, `fleetd.sh`, or a name under either. */
export function ownName(service: Service, host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return [service.config.baseDomain, ...FLEETD_NAMES].some((own) => name === own || name.endsWith(`.${own}`));
}

/** The refusal of one of the service's own names, as a caller that checks a typed address says it. */
export const ownWords = (host: string) => `${host} is fleetd's own address: ${serviceLabel()} doesn't call itself through the internet.`;

function v4Bytes(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  return bytes.every((b) => b >= 0 && b <= 255) ? bytes : undefined;
}

export function v6Bytes(text: string): number[] | undefined {
  if (text.includes("%")) return undefined;
  // A dotted IPv4 tail (::ffff:1.2.3.4) as the two groups it stands for.
  let groupsText = text;
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = v4Bytes(dotted[2] as string);
    if (!v4) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    groupsText = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = groupsText.split("::");
  if (halves.length > 2) return undefined;
  const groups = (s: string) => (s === "" ? [] : s.split(":"));
  const left = groups(halves[0] ?? "");
  const right = halves.length === 2 ? groups(halves[1] ?? "") : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0) return undefined;
  const all = [...left, ...Array<string>(fill).fill("0"), ...right];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
  return all.flatMap((g) => [Number.parseInt(g, 16) >> 8, Number.parseInt(g, 16) & 0xff]);
}

/** Whether an IPv4 address is a public one: not this network, private, shared, loopback, link-local, test or reserved. */
function publicV4([a, b, c]: number[]): boolean {
  if (a === undefined || b === undefined || c === undefined) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/**
 * Whether `address` (an IP literal) may be fetched: an IPv4 address that `publicV4` takes, or an IPv6 global unicast
 * address (2000::/3) that isn't documentation, Teredo, or 6to4 around an address IPv4 refuses. An IPv4 address in an
 * IPv6 one (::ffff:a.b.c.d) is judged as itself. Everything else is refused: loopback, unique local (a cloud's
 * metadata at fd00:ec2::254 among them), link-local, multicast, NAT64.
 */
export function isPublicAddress(address: string): boolean {
  const v4 = v4Bytes(address);
  if (v4) return publicV4(v4);
  const v6 = v6Bytes(address.replace(/^\[|\]$/g, ""));
  if (!v6) return false;
  const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = v6;
  if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) return publicV4(v6.slice(12));
  if ((b0 & 0xe0) !== 0x20) return false;
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0x0d && b3 === 0xb8) return false;
  if (b0 === 0x20 && b1 === 0x01 && b2 === 0 && b3 === 0) return false;
  if (b0 === 0x20 && b1 === 0x02) return publicV4(v6.slice(2, 6));
  return true;
}

const resolveAll = (host: string): Promise<string[]> =>
  new Promise((resolve, reject) => dnsLookup(host, { all: true, verbatim: true }, (error, found) => (error ? reject(error) : resolve(found.map((f) => f.address)))));

/** The addresses `host` may be reached at, each one checked; refuses when any is not public. */
export async function checked(seam: FetchSeam, host: string): Promise<string[]> {
  const bare = host.replace(/^\[|\]$/g, "");
  let found: string[];
  if (isIP(bare)) found = [bare];
  else {
    try {
      found = await (seam.resolve ?? (tsName(bare) ? publicDns : resolveAll))(bare);
    } catch {
      throw new FetchRefused("unreachable", `${host} doesn't resolve.`);
    }
  }
  if (found.length === 0) throw new FetchRefused("unreachable", `${host} doesn't resolve.`);
  for (const address of found) {
    if (!isPublicAddress(address) && !seam.allow?.(address)) throw new FetchRefused("address", `${host} is a private or reserved address; only public addresses are fetched.`);
  }
  return found;
}

type Hop = { url: URL; method: string; headers: Record<string, string>; body?: string | Uint8Array };

type Streaming = { signal: AbortSignal; ready: (response: Response) => void };

function once(seam: FetchSeam, hop: Hop, maxBytes: number, signal: AbortSignal, streaming?: Streaming): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const host = hop.url.hostname;
    const literal = isIP(host.replace(/^\[|\]$/g, "")) !== 0;
    const pinned = (_name: string, options: { all?: boolean }, done: (...args: unknown[]) => void) => {
      checked(seam, host).then(
        (addresses) => {
          const first = addresses[0] as string;
          if (options?.all) done(null, addresses.map((address) => ({ address, family: isIP(address) })));
          else done(null, first, isIP(first));
        },
        (error) => done(error),
      );
    };
    const go = () => {
      const request = (hop.url.protocol === "https:" ? https : http).request(
        {
          protocol: hop.url.protocol,
          hostname: host.replace(/^\[|\]$/g, ""),
          port: hop.url.port || undefined,
          path: `${hop.url.pathname}${hop.url.search}`,
          method: hop.method,
          headers: { ...hop.headers, ...(hop.body !== undefined ? { "content-length": String(typeof hop.body === "string" ? Buffer.byteLength(hop.body) : hop.body.length) } : {}) },
          ...(literal ? {} : { lookup: pinned as never }),
          ...(seam.ca ? { ca: seam.ca } : {}),
          agent: false,
          signal,
        },
        (response) => {
          const declared = Number(response.headers["content-length"]);
          if (Number.isFinite(declared) && declared > maxBytes) {
            response.destroy();
            reject(new FetchRefused("too_large", `${hop.url.origin} answered more than ${maxBytes} bytes.`));
            return;
          }
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
          }
          const info = { status: response.statusCode ?? 0, headers, url: hop.url.href };
          let size = 0;
          if (streaming && info.status === 200) {
            // Return headers immediately, but hold the team's slot until the body ends. A slow
            // reader backpressures the socket; cancellation propagates upstream too.
            const stream = new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                size += chunk.length;
                if (size > maxBytes) throw new FetchRefused("too_large", `${hop.url.origin} answered more than ${maxBytes} bytes.`);
                controller.enqueue(chunk);
              },
            });
            const incoming = Readable.toWeb(response) as ReadableStream<Uint8Array>;
            streaming.ready(new Response(stream.readable, info));
            incoming.pipeTo(stream.writable, { signal }).then(() => resolve({ ...info, body: new Uint8Array() }), reject);
            return;
          }
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              response.destroy();
              reject(new FetchRefused("too_large", `${hop.url.origin} answered more than ${maxBytes} bytes.`));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => resolve({ ...info, body: new Uint8Array(Buffer.concat(chunks)) }));
          response.on("error", (error) => reject(error));
        },
      );
      request.on("error", (error) => reject(error));
      if (hop.body !== undefined) request.write(hop.body);
      request.end();
    };
    // An address given as an IP literal never goes through a lookup: it is checked here.
    if (literal) checked(seam, host).then(go, reject);
    else go();
  });
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);
/** What a request keeps when a redirect takes it to another origin. Any other header may hold a key, whatever its name. */
const TO_ANY_ORIGIN = new Set(["accept", "accept-encoding", "accept-language", "content-type", "user-agent"]);

/**
 * Fetches a typed address under the rules at the top of this file; throws FetchRefused when they refuse it. It waits
 * its turn among the team's fetches on this instance, and its deadline runs from its turn.
 */
export function guardedFetch(service: Service, address: string, init: Guarded): Promise<Fetched> {
  if (init.ownTurn) return fetchNow(service, address, init);
  const key = init.lane ? `${init.team}:${init.lane}` : init.team;
  return inFlight(service).run(key, () => fetchNow(service, address, init), init.signal);
}

/** A streaming POST, for a relay to a model's endpoint. Same address checks, timeout, size and per-team
 * limits. Never follows redirects; only successful 200 responses are streamed. */
export function guardedPostStream(service: Service, address: string, init: Guarded & { signal: AbortSignal }): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  const exchange = async () => {
    const answer = await fetchNow(service, address, { ...init, method: "POST", redirect: "none" }, { signal: init.signal, ready: resolve });
    if (answer.status !== 200) resolve(new Response([204, 205, 304].includes(answer.status) ? null : answer.body, answer));
  };
  void (init.ownTurn ? exchange() : inFlight(service).run(init.team, exchange)).catch(reject);
  return promise;
}

async function fetchNow(service: Service, address: string, init: Guarded, streaming?: Streaming): Promise<Fetched> {
  const seam = fetchSeam(service);
  const maxBytes = init.maxBytes ?? 1024 * 1024;
  const mode = init.redirect ?? "none";
  const controller = new AbortController();
  const deadline = init.timeoutMs ?? 20_000;
  const timer = setTimeout(() => controller.abort(), deadline);
  const parse = (text: string, base?: URL) => {
    let url: URL;
    try {
      url = new URL(text, base);
    } catch {
      throw new FetchRefused("scheme", "Not an address.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchRefused("scheme", "Only http and https addresses are fetched.");
    if (url.username || url.password) throw new FetchRefused("scheme", "An address with a user name or password isn't fetched.");
    if (ownName(service, url.hostname) && url.hostname.toLowerCase() !== init.reach?.toLowerCase()) throw new FetchRefused("own", ownWords(url.hostname));
    return url;
  };
  const first = parse(address);
  let hop: Hop = { url: first, method: (init.method ?? "GET").toUpperCase(), headers: { ...(init.headers ?? {}) }, ...(init.body !== undefined ? { body: init.body } : {}) };
  try {
    for (let hops = 0; ; hops++) {
      let answer: Fetched;
      try {
        const signals = [controller.signal, ...(init.signal ? [init.signal] : []), ...(streaming ? [streaming.signal] : [])];
        const signal = signals.length === 1 ? controller.signal : AbortSignal.any(signals);
        signal.throwIfAborted();
        answer = await once(seam, hop, maxBytes, signal, streaming);
      } catch (error) {
        if (error instanceof FetchRefused) throw error;
        if (controller.signal.aborted) throw new FetchRefused("timeout", `${hop.url.origin} didn't answer within ${Math.round(deadline / 1000)} s.`);
        if (init.signal?.aborted && !streaming) throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
        throw new FetchRefused("unreachable", `${hop.url.origin} couldn't be reached.`, { cause: error });
      }
      const location = answer.headers.get("location");
      if (mode === "none" || !REDIRECT.has(answer.status) || !location) return answer;
      if (hops + 1 > MAX_HOPS) throw new FetchRefused("redirect", `More than ${MAX_HOPS} redirects.`);
      const next = parse(location, hop.url);
      if (mode === "same-origin" && next.origin !== first.origin) throw new FetchRefused("redirect", `A redirect to another origin (${next.origin}) isn't followed.`);
      const toGet = answer.status === 303 ? hop.method !== "HEAD" : (answer.status === 301 || answer.status === 302) && hop.method === "POST";
      const headers = Object.fromEntries(
        Object.entries(hop.headers).filter(([name]) => {
          const lower = name.toLowerCase();
          if (next.origin !== hop.url.origin && !TO_ANY_ORIGIN.has(lower)) return false;
          return !(toGet && (lower === "content-type" || lower === "content-length"));
        }),
      );
      hop = toGet ? { url: next, method: "GET", headers } : { ...hop, url: next, headers };
    }
  } finally {
    clearTimeout(timer);
  }
}
