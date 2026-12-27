// `fleetd login` / `fleetd logout` against a workspace served for the test: the key is handed over once and kept 0600,
// logout revokes it there, --key-file still wins over the sign-in, and with no sign-in a command says to run fleetd login.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginApprove, loginPoll, loginStart, logins, logout, MAX_PENDING, MAX_PENDING_PER_ADDRESS } from "../src/hub/login/http.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import { loginCommand, logoutCommand, readSignIn, signInFile } from "../src/cli/login.ts";
import { keyAndUrl, Refused } from "../src/cli/steer.ts";
import { testHub } from "./people-kit.ts";

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "fleetd-login-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const savedHome = process.env.FLEETD_HOME;
beforeEach(() => {
  process.env.FLEETD_HOME = scratch();
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FLEETD_HOME;
  else process.env.FLEETD_HOME = savedHome;
});

/** A workspace on a loopback port with the sign-in routes, and an owner's device to allow from. */
function served() {
  // Listening on every address, the workspace names itself by the address it was reached at, as on a devbox.
  const t = testHub({ host: "0.0.0.0" });
  const owner = t.hub.auth.keys.createKeyFor("laptop", [{ role: "admin", machines: "*" }], "human", undefined).key;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const ctx = { hub: t.hub, ip: "127.0.0.1", params: {} } as unknown as RouteContext;
      const path = new URL(req.url).pathname;
      const route = { "/login/start": loginStart, "/login/poll": loginPoll, "/login/approve": loginApprove, "/logout": logout }[path];
      return (await route?.(req, ctx)) ?? new Response(null, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  /** What the app does on Allow (or Don't allow): the page's token, answered with the owner's device key. */
  const answer = async (approveUrl: string, allow: boolean) => {
    const token = new URL(approveUrl).searchParams.get("token");
    const res = await fetch(`${url}/login/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner}` },
      body: JSON.stringify({ token, allow }),
    });
    expect(res.status).toBe(200);
  };
  return { ...t, server, url, answer };
}

const quiet = () => [spyOn(process.stdout, "write").mockImplementation(() => true), spyOn(process.stderr, "write").mockImplementation(() => true)];

test("login keeps the key 0600 with the workspace's address, hands it over once, and logout revokes it there", async () => {
  const w = served();
  const spies = quiet();
  try {
    let page = "";
    const code = await loginCommand([w.url], {
      open: (url) => {
        page = url;
        void w.answer(url, true);
      },
      wait: async (ms) => {
        w.clock.advance(ms);
        await Bun.sleep(5);
      },
      now: () => w.clock.now(),
      deviceName: () => "Sam's Mac",
    });
    expect(code).toBe(0);
    expect(page.startsWith(`${w.url}/login/approve?token=`)).toBe(true);
    expect(statSync(signInFile()).mode & 0o777).toBe(0o600);
    const kept = readSignIn()!;
    expect(kept.workspace).toBe(w.url);
    const info = w.hub.auth.verify(kept.key);
    expect(info.name).toBe("Command line on Sam's Mac");
    expect(info.kind).toBe("human");

    expect(await logoutCommand([])).toBe(0);
    expect(() => w.hub.auth.verify(kept.key)).toThrow();
    expect(readSignIn()).toBeUndefined();
  } finally {
    for (const s of spies) s.mockRestore();
    w.server.stop(true);
  }
});

test("a sign-in is collected once, and Don't allow makes no key", async () => {
  const w = served();
  const start = async () => (await (await fetch(`${w.url}/login/start`, { method: "POST", body: JSON.stringify({ deviceName: "pc" }) })).json()) as any;
  const poll = (deviceCode: string) => fetch(`${w.url}/login/poll`, { method: "POST", body: JSON.stringify({ deviceCode }) });
  try {
    const allowed = await start();
    await w.answer(allowed.approveUrl, true);
    const first = await poll(allowed.deviceCode);
    expect(first.status).toBe(200);
    expect(((await first.json()) as any).status).toBe("approved");
    w.clock.advance(5_000);
    expect((await poll(allowed.deviceCode)).status).toBe(410);

    const keysBefore = w.hub.auth.keys.list().length;
    const denied = await start();
    await w.answer(denied.approveUrl, false);
    expect((await poll(denied.deviceCode)).status).toBe(403);
    expect(w.hub.auth.keys.list().length).toBe(keysBefore);

    // Never allowed in time: gone after ten minutes.
    const late = await start();
    w.clock.advance(10 * 60_000);
    expect((await poll(late.deviceCode)).status).toBe(410);
    expect(logins(w.hub).byPageToken(new URL(late.approveUrl).searchParams.get("token")!, w.clock.now())).toBeUndefined();
  } finally {
    w.server.stop(true);
  }
});

test("one address keeps a few sign-ins waiting, its oldest making way: it can't fill the workspace's, and others still start", async () => {
  const t = testHub({ host: "0.0.0.0" });
  const from = (ip: string) => ({ hub: t.hub, ip, params: {} }) as unknown as RouteContext;
  const json = (path: string, body: unknown) => new Request(`http://devbox:4790${path}`, { method: "POST", body: JSON.stringify(body), headers: { host: "devbox:4790" } });
  const start = async (ip: string) => {
    const res = (await loginStart(json("/login/start", { deviceName: "laptop" }), from(ip))) as Response;
    return res.status === 200 ? ((await res.json()) as { deviceCode: string }).deviceCode : res.status;
  };
  const poll = async (deviceCode: unknown) => ((await loginPoll(json("/login/poll", { deviceCode }), from("100.64.0.1"))) as Response).status;
  // Ten minutes of one address starting as fast as it may: it never holds more than its few.
  const mine: (string | number)[] = [];
  for (let minute = 0; minute < 9; minute++) {
    for (let i = 0; i < 10; i++) mine.push(await start("100.64.0.1"));
    t.clock.advance(60_000);
  }
  expect(mine.every((code) => typeof code === "string")).toBe(true);
  expect(logins(t.hub).pendingCount()).toBe(MAX_PENDING_PER_ADDRESS);
  // The newest wait on; the ones before them ended, as an expired one does.
  expect(await poll(mine.at(-1))).toBe(200);
  expect(await poll(mine.at(-MAX_PENDING_PER_ADDRESS))).toBe(200);
  expect(await poll(mine.at(-MAX_PENDING_PER_ADDRESS - 1))).toBe(410);
  // Someone else's is untouched by all of it.
  const theirs = await start("100.64.0.2");
  for (let i = 0; i < 10; i++) await start("100.64.0.1");
  expect(await poll(theirs)).toBe(200);
});

test("a sign-in's calls read at most 4 KiB of a body, its length told ahead or not", async () => {
  const { url, server, hub } = served();
  try {
    const owner = hub.auth.keys.createKeyFor("phone", [{ role: "admin", machines: "*" }], "human", undefined).key;
    const post = async (path: string, body: object, size: number, streamed = false) => {
      const text = JSON.stringify(body).padEnd(size, " ");
      const res = await fetch(`${url}${path}`, { method: "POST", headers: { authorization: `Bearer ${owner}` }, body: streamed ? new Blob([text]).stream() : text });
      return { status: res.status, body: (await res.json()) as { deviceCode: string; approveUrl: string; status?: string } };
    };
    const over = async (path: string, body: object) => [(await post(path, body, 4097)).status, (await post(path, body, 64 * 1024, true)).status];
    expect(await over("/login/start", { deviceName: "laptop" })).toEqual([400, 400]);
    const started = await post("/login/start", { deviceName: "laptop" }, 4096);
    expect(started.status).toBe(200);
    const token = new URL(started.body.approveUrl).searchParams.get("token");
    const { deviceCode } = started.body;
    expect(await over("/login/approve", { token, allow: true })).toEqual([410, 410]);
    expect(await over("/login/poll", { deviceCode })).toEqual([410, 410]);
    // None of those answered or spent it: the same sign-in is still allowed and collected.
    expect((await post("/login/approve", { token, allow: true }, 4096)).body).toMatchObject({ status: "allowed" });
    expect((await post("/login/poll", { deviceCode }, 4096)).body).toMatchObject({ status: "approved" });
  } finally {
    await server.stop(true);
  }
});

test("at the workspace's count of open sign-ins a start is still served: the oldest nobody allowed of the address with the most ends", () => {
  const t = testHub({ host: "0.0.0.0" });
  const all = logins(t.hub);
  const now = () => t.clock.now();
  const start = (ip: string) => {
    t.clock.advance(1);
    return all.start("laptop", now(), ip);
  };
  const open = (s: ReturnType<typeof start>) => s !== undefined && all.byDeviceCode(s.deviceCode, now()) !== undefined;
  // One address holds its few, the oldest of all; the others hold two each, up to the count.
  const most = Array.from({ length: MAX_PENDING_PER_ADDRESS }, () => start("100.64.0.1"));
  const others: ReturnType<typeof start>[] = [];
  for (let i = 0; all.pendingCount() < MAX_PENDING; i++) others.push(start(`100.64.1.${Math.floor(i / 2)}`));
  expect(all.pendingCount()).toBe(MAX_PENDING);
  // The second of the fullest address is allowed, and waits for its poll.
  most[1]!.pending.answer = { allow: true, personId: "p1" as never, role: "admin" };

  // A start from a new address takes the place of the fullest address's oldest; then of its next nobody allowed.
  const [a, b] = [start("100.64.2.1"), start("100.64.2.2")];
  expect([a, b].map(open)).toEqual([true, true]);
  expect(most.map(open)).toEqual([false, true, false, true, true]);
  expect(others.every(open)).toBe(true);
  expect(all.pendingCount()).toBe(MAX_PENDING);

  // Every open one allowed: none gives way, and a start waits.
  for (const [, p] of (all as unknown as { byDevice: Map<string, { answer?: unknown }> }).byDevice) p.answer = { allow: true, personId: "p1", role: "admin" };
  expect(start("100.64.2.3")).toBeUndefined();
  expect(all.pendingCount()).toBe(MAX_PENDING);
});

test("--key-file wins over the sign-in, whose key goes to no other workspace", () => {
  const dir = scratch();
  writeFileSync(signInFile(), JSON.stringify({ workspace: "https://team.example", name: "team", keyId: "key_a", key: `fld_${"a".repeat(52)}` }));
  const keyFile = join(dir, "other.key");
  writeFileSync(keyFile, `fld_${"b".repeat(52)}\n`);
  expect(keyAndUrl(keyFile, "https://other.example")).toEqual({ url: "https://other.example", key: `fld_${"b".repeat(52)}` });
  expect(keyAndUrl(undefined, undefined)).toEqual({ url: "https://team.example", key: `fld_${"a".repeat(52)}` });
  expect(() => keyAndUrl(undefined, "https://other.example")).toThrow(Refused);
});
