// Where a cloud team's linked machine may call an added endpoint (`SessionConnection.reach`): the address is checked at
// each call, and the connection goes to the one checked.
import { afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import dns from "node:dns/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionFetch, fetchAt } from "../src/node/actions/connections.ts";
import { AddressRefused } from "../src/shared/connection_probe.ts";

const NAME = "https://models.example.com/v1";
const PRIVATE = "leads to a private address on this machine";
const undo: (() => void)[] = [];
afterEach(() => {
  for (const f of undo.splice(0)) f();
});

/** The name's addresses at each lookup, the last ones from then on. */
function names(...answers: string[][]) {
  let n = 0;
  const spy = spyOn(dns, "lookup").mockImplementation((async () => answers[Math.min(n++, answers.length - 1)]!.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))) as never);
  undo.push(() => spy.mockRestore());
  return spy;
}
/** Calls that went out, by the IP they went to. */
function calls(answer: (ip: string) => ReturnType<typeof fetchAt> = () => async () => new Response("ok")) {
  const to: string[] = [];
  return { to, at: (ip: string) => (to.push(ip), answer(ip)) };
}

const OUT = ["10.0.0.7", "172.16.3.1", "192.168.1.9", "127.0.0.1", "0.0.0.0", "169.254.169.254", "100.101.1.2", "::1", "::", "fd00::7", "fd7a:115c:a1e0::7", "fe80::1", "fe80::1%eth0", "::ffff:10.0.0.7", "::ffff:a00:7", "::ffff:169.254.169.254", "64:ff9b::a00:7"];
for (const ip of OUT) {
  test(`public only: a name that leads to ${ip} is not called, nor one that has it beside a public address`, async () => {
    for (const found of [[ip], ["93.184.216.34", ip], [ip, "93.184.216.34"]]) {
      names(found);
      const c = calls();
      const refused = await connectionFetch(NAME, "public", c.at)(`${NAME}/models`).catch((e: Error) => e);
      expect(refused).toBeInstanceOf(AddressRefused);
      expect((refused as Error).message).toStartWith(`models.example.com ${PRIVATE}`);
      expect(c.to).toEqual([]);
    }
  });
}

test("public only: an IP typed as the address is held to the same, however it is written", async () => {
  const lookup = names(["93.184.216.34"]);
  for (const host of ["10.0.0.7", "127.0.0.1", "2130706433", "0x7f.1", "169.254.169.254", "100.101.1.2", "[::1]", "[fe80::1]", "[::ffff:10.0.0.7]", "[::ffff:a9fe:a9fe]"]) {
    const c = calls();
    expect(await connectionFetch(`https://${host}/v1`, "public", c.at)(`https://${host}/v1/models`).catch((e: Error) => e.message)).toContain(PRIVATE);
    expect(c.to).toEqual([]);
  }
  for (const [host, ip] of [["93.184.216.34", "93.184.216.34"], ["[2606:4700::6810:1]", "2606:4700::6810:1"]] as const) {
    const c = calls();
    await connectionFetch(`https://${host}/v1`, "public", c.at)(`https://${host}/v1/models`);
    expect(c.to).toEqual([ip]);
  }
  expect(lookup).not.toHaveBeenCalled();
});

test("a name that is public at first and private later is refused from then on, with one lookup a call", async () => {
  const lookup = names(["93.184.216.34", "2606:4700::6810:1"], ["10.0.0.7"]);
  const c = calls();
  const ask = connectionFetch(NAME, "public", c.at);
  expect((await ask(`${NAME}/models`)).status).toBe(200);
  await expect(ask(`${NAME}/chat/completions`)).rejects.toThrow(PRIVATE);
  expect(c.to).toEqual(["93.184.216.34"]);
  expect(lookup).toHaveBeenCalledTimes(2);
});

const TEAM = { tailnet: "tail1234.ts.net" };
const on = (suffix?: string) => async () => ({ running: true, ...(suffix === undefined ? {} : { suffix }) });
test("on the tailnet only: its addresses, and nothing else", async () => {
  const url = "http://devbox.tail1234.ts.net:8000/v1";
  for (const ip of ["100.101.1.2", "fd7a:115c:a1e0::7"]) {
    names([ip]);
    const c = calls();
    await connectionFetch(url, TEAM, c.at, on("Tail1234.ts.net."))(`${url}/models`);
    expect(c.to).toEqual([ip]);
  }
  for (const found of [["93.184.216.34"], ["10.0.0.7"], ["100.101.1.2", "10.0.0.7"], []]) {
    names(found);
    const c = calls();
    await expect(connectionFetch(url, TEAM, c.at, on("tail1234.ts.net"))(`${url}/models`)).rejects.toThrow("isn't on your tailnet");
    expect(c.to).toEqual([]);
  }
});

test("on the tailnet only: a machine on another tailnet, or on none, calls nothing there, an IP typed as the address too", async () => {
  const lookup = names(["100.101.1.2"]);
  for (const url of ["http://100.101.1.2:8000/v1", "http://[fd7a:115c:a1e0::7]:8000/v1", "http://devbox.tail1234.ts.net:8000/v1"]) {
    for (const [reach, here] of [[TEAM, on("tail9999.ts.net")], [TEAM, on()], [TEAM, async () => ({ running: false })], [{ tailnet: "" }, on("")]] as const) {
      const c = calls();
      const refused = await connectionFetch(url, reach, c.at, here)(`${url}/models`).catch((e: Error) => e);
      expect(refused).toBeInstanceOf(AddressRefused);
      expect((refused as Error).message).toStartWith("This machine isn't on your team's tailnet");
      expect(c.to).toEqual([]);
    }
  }
  expect(lookup).not.toHaveBeenCalled();
});

test("on the tailnet only: which one the machine is on is asked at each call, and a device another tailnet shares is called", async () => {
  names(["100.101.1.2"]);
  const url = "http://box.other.ts.net:8000/v1";
  const at = ["tail1234.ts.net", "tail9999.ts.net"];
  const c = calls();
  const ask = connectionFetch(url, TEAM, c.at, () => on(at.shift())());
  expect((await ask(`${url}/models`)).status).toBe(200);
  await expect(ask(`${url}/chat/completions`)).rejects.toThrow("isn't on your team's tailnet");
  expect(c.to).toEqual(["100.101.1.2"]);
});

let cert: { cert: string; key: string };
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "reach-"));
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "k.pem", "-out", "c.pem", "-days", "2", "-subj", "/CN=models.example.com", "-addext", "subjectAltName=DNS:models.example.com"], { cwd: dir });
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  cert = { cert: readFileSync(join(dir, "c.pem"), "utf8"), key: readFileSync(join(dir, "k.pem"), "utf8") };
});

test("the connection goes to the address checked, under the name: its Host, its certificate, streamed, past a proxy, and a redirect given back", async () => {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const hosts: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: cert,
    fetch: (r) => {
      hosts.push(r.headers.get("host"));
      if (r.url.endsWith("/moved")) return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } });
      return new Response(new ReadableStream({ start: async (c) => (c.enqueue(new TextEncoder().encode("one")), await held, c.close()) }));
    },
  });
  const proxied: string[] = [];
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => (proxied.push(r.url), new Response("proxied")) });
  const before = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
  undo.push(() => {
    if (before === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = before;
    void server.stop(true);
    void proxy.stop(true);
  });
  names(["93.184.216.34"]);
  const to = calls(() => fetchAt("127.0.0.1", cert.cert)).at;
  const url = `https://models.example.com:${server.port}/v1`;
  const answer = await connectionFetch(url, "public", to)(`${url}/chat`, { method: "POST", body: "{}", headers: { "x-api-key": "k" } });
  const reader = answer.body!.getReader();
  // Its first piece is here while the rest is still to come.
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("one");
  release();
  expect((await reader.read()).done).toBe(true);
  expect((await connectionFetch(url, "public", to)(`${url}/moved`)).status).toBe(307);
  expect(hosts).toEqual([`models.example.com:${server.port}`, `models.example.com:${server.port}`]);

  const other = `https://other.example.com:${server.port}/v1`;
  await expect(connectionFetch(other, "public", to)(`${other}/chat`)).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  await expect(connectionFetch(url, "public", () => fetchAt("127.0.0.1"))(`${url}/chat`)).rejects.toMatchObject({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  expect(proxied).toEqual([]);
});

test("without it, as on self-hosted, an address on one's own network is called as before, with no check", async () => {
  const lookup = names(["10.0.0.7"]);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("home") });
  undo.push(() => void server.stop(true));
  const c = calls();
  const url = `http://127.0.0.1:${server.port}/v1`;
  expect(await (await connectionFetch(url, undefined, c.at)(`${url}/models`)).text()).toBe("home");
  expect(c.to).toEqual([]);
  expect(lookup).not.toHaveBeenCalled();
});
