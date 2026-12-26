// The guarded fetch of an address a person typed: public addresses only, after resolution and on every redirect,
// with a deadline and a size cap. The stand-in servers are on loopback, which a test lets this one instance reach
// through its own seam; everything else stays refused.
import { afterAll, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { FetchRefused, fetchSeam, guardedFetch, guardedPostStream, isPublicAddress, ownName } from "../../src/artifacts/fetch.ts";

/** Whose fetches these are: a team has at most FETCHES_PER_TEAM in flight per instance. */
const T = "00000000-0000-4000-8000-00000000000a";

type Seen = { method: string; path: string; authorization: string | null; headers: Headers; body: string };
function server(answer: (request: Request, url: URL) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      seen.push({ method: request.method, path: url.pathname, authorization: request.headers.get("authorization"), headers: request.headers, body: await request.text() });
      return answer(request, url);
    },
  });
  return { url: `http://127.0.0.1:${s.port}`, seen, stop: () => s.stop(true) };
}

const other = server((_r, url) => new Response(`other ${url.pathname}`));
const main = server((_r, url) => {
  switch (url.pathname) {
    case "/hello":
      return new Response("hello");
    case "/same":
      return Response.redirect(`${main.url}/hello`, 302);
    case "/away":
      return Response.redirect(`${other.url}/there`, 302);
    case "/away-kept":
      return Response.redirect(`${other.url}/there`, 307);
    case "/metadata":
      return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
    case "/loop":
      return Response.redirect(`${main.url}/loop`, 302);
    case "/big":
      return new Response("x".repeat(5000));
    case "/own":
      return Response.redirect("https://inner.fleetd.test/private/list", 302);
    case "/held":
      if (!holding.on) return new Response("held");
      return new Promise<Response>((resolve) => {
        held.push(() => resolve(new Response("held")));
        for (const wake of heldWaits.splice(0)) wake();
      });
    case "/slow":
      return new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("late")), 2000));
    case "/post":
      return Response.redirect(`${main.url}/hello`, 302);
    case "/keep":
      return Response.redirect(`${main.url}/hello`, 307);
    default:
      return new Response("no", { status: 404 });
  }
});
/** The answers of `/held`, each sent when the test lets it go; off, `/held` answers at once. */
const held: (() => void)[] = [];
const holding = { on: true };
/** Woken as each `/held` request is held. */
const heldWaits: (() => void)[] = [];
afterAll(() => {
  main.stop();
  other.stop();
});

/** An instance that may reach the stand-ins on loopback, and resolves `stand-in.test` to them. */
function allowed(): Service {
  const service = { config: { baseDomain: "fleetd.test" } } as unknown as Service;
  Object.assign(fetchSeam(service), {
    allow: (address: string) => address === "127.0.0.1",
    resolve: async (host: string) => (host === "stand-in.test" || host.endsWith("fleetd.test") || host.endsWith("fleetd.sh") ? ["127.0.0.1"] : host === "inside.test" ? ["10.1.2.3"] : host === "both.test" ? ["93.184.216.34", "10.0.0.1"] : []),
  });
  return service;
}

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof FetchRefused) return error.reason;
    throw error;
  }
  return "fetched";
};

test("public addresses only: private, loopback, link-local, shared, metadata, and their IPv6 forms are refused", () => {
  for (const ok of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2a01:4f8::1", "::ffff:93.184.216.34", "2002:5db8:d822::1"]) expect([ok, isPublicAddress(ok)]).toEqual([ok, true]);
  for (const no of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.5.4",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.255",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "192.0.0.170",
    "198.18.0.1",
    "::1",
    "::",
    "fe80::1",
    "fd00:ec2::254",
    "fc00::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::1",
    "2001:db8::1",
    "2001:0:4136:e378::1",
    "fe80::1%eth0",
    "not an address",
    "1.2.3",
  ]) {
    expect([no, isPublicAddress(no)]).toEqual([no, false]);
  }
});

test("a name is checked by every address it resolves to, and the connection goes to the one checked", async () => {
  const service = allowed();
  expect(await refusal(guardedFetch(service, "http://inside.test/", { team: T }))).toBe("address");
  expect(await refusal(guardedFetch(service, "http://both.test/", { team: T }))).toBe("address");
  expect(await refusal(guardedFetch(service, "http://nowhere.test/", { team: T }))).toBe("unreachable");
  const port = new URL(main.url).port;
  const answer = await guardedFetch(service, `http://stand-in.test:${port}/hello`, { team: T });
  expect(new TextDecoder().decode(answer.body)).toBe("hello");
});

test("only http and https, with no user name in the address", async () => {
  for (const bad of ["file:///etc/passwd", "ftp://example.com/", "gopher://x/", "http://user:pw@example.com/", "not a url"]) {
    expect(await refusal(guardedFetch(allowed(), bad, { team: T }))).toBe("scheme");
  }
});

test("redirects: the answer itself by default, followed within the origin or anywhere as asked, each hop checked", async () => {
  const service = allowed();
  expect((await guardedFetch(service, `${main.url}/same`, { team: T })).status).toBe(302);
  const same = await guardedFetch(service, `${main.url}/same`, { team: T, redirect: "same-origin" });
  expect([same.status, same.url, new TextDecoder().decode(same.body)]).toEqual([200, `${main.url}/hello`, "hello"]);
  expect(await refusal(guardedFetch(service, `${main.url}/away`, { team: T, redirect: "same-origin" }))).toBe("redirect");
  const away = await guardedFetch(service, `${main.url}/away`, { team: T, redirect: "any", headers: { authorization: "Bearer typed-key" } });
  expect(new TextDecoder().decode(away.body)).toBe("other /there");
  // The key went to the address typed, and not on to another origin.
  expect(main.seen.at(-1)?.authorization).toBe("Bearer typed-key");
  expect(other.seen.at(-1)?.authorization).toBeNull();
  expect(await refusal(guardedFetch(service, `${main.url}/metadata`, { team: T, redirect: "any" }))).toBe("address");
  expect(await refusal(guardedFetch(service, `${main.url}/loop`, { team: T, redirect: "any" }))).toBe("redirect");
});

test("only plain headers follow a redirect to another origin, whatever a key's header is called; within the origin all do", async () => {
  const service = allowed();
  const plain = { Accept: "application/json", "accept-language": "en", "Content-Type": "text/plain", "User-Agent": "fleetd-test" };
  const keys = { Authorization: "Bearer k", Cookie: "s=k", "Proxy-Authorization": "Basic k", "X-Api-Key": "k", "x-made-up": "k" };
  const got = (headers: Headers | undefined, names: object) => Object.fromEntries(Object.keys(names).map((name) => [name, headers?.get(name) ?? null]));
  const none = Object.fromEntries(Object.keys(keys).map((name) => [name, null]));
  await guardedFetch(service, `${main.url}/away-kept`, { team: T, redirect: "any", method: "POST", body: "typed", headers: { ...plain, ...keys } });
  expect(got(main.seen.at(-1)?.headers, keys)).toEqual(keys);
  expect(other.seen.at(-1)).toMatchObject({ method: "POST", body: "typed" });
  expect(got(other.seen.at(-1)?.headers, plain)).toEqual(plain);
  expect(got(other.seen.at(-1)?.headers, keys)).toEqual(none);
  await guardedFetch(service, `${main.url}/keep`, { team: T, redirect: "any", method: "POST", body: "typed", headers: { ...plain, ...keys } });
  expect(main.seen.at(-1)?.path).toBe("/hello");
  expect(got(main.seen.at(-1)?.headers, keys)).toEqual(keys);
});

test("the service's own names are refused at the first hop and at any redirect, whatever they resolve to; one named in reach passes", async () => {
  const service = allowed();
  for (const own of ["https://fleetd.test/", "https://acme.fleetd.test/oauth/callback", "https://INNER.FLEETD.TEST./private", "https://fleetd.sh/", "https://push.fleetd.sh/v1/push"]) {
    expect([own, await refusal(guardedFetch(service, own, { team: T }))]).toEqual([own, "own"]);
  }
  expect(await refusal(guardedFetch(service, `${main.url}/own`, { team: T, redirect: "any" }))).toBe("own");
  expect(main.seen.at(-1)?.path).toBe("/own");
  for (const not of ["notfleetd.test", "fleetd.test.example.com", "fleetd.shop"]) expect([not, ownName(service, not)]).toEqual([not, false]);
  const port = new URL(main.url).port;
  const relay = await guardedFetch(service, `http://push.fleetd.sh:${port}/hello`, { team: T, reach: "push.fleetd.sh" });
  expect(new TextDecoder().decode(relay.body)).toBe("hello");
  expect(await refusal(guardedFetch(service, `http://other.fleetd.sh:${port}/hello`, { team: T, reach: "push.fleetd.sh" }))).toBe("own");
});

test("a guarded Responses stream delivers its first event before upstream closes and keeps the size limit", async () => {
  const finish = Promise.withResolvers<void>();
  const api = server(() => new Response(new ReadableStream({
    async start(c) {
      c.enqueue(Buffer.from("data: first\n\n"));
      await finish.promise;
      c.enqueue(Buffer.from("data: another event\n\n"));
      c.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  try {
    const res = await guardedPostStream(allowed(), api.url, { team: T, maxBytes: 16, signal: AbortSignal.timeout(5000) });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    finish.resolve();
    await expect(reader.read()).rejects.toThrow();
    expect(api.seen[0]?.method).toBe("POST");
  } finally {
    finish.resolve();
    api.stop();
  }
});
