// fleetd's sign-in return page on the accounts host (src/mcp_servers/oauth_return.ts): it forwards a sign-in back to a
// self-hosted workspace named in the state, refuses any other, and never shows or logs the one-time code.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { returnPageFor, returnState } from "fleetd/shared/oauth_return";
import type { Instance } from "../../src/instance.ts";
import { area } from "../../src/mcp_servers/area.ts";
import { BASE_DOMAIN, database, instance, type TestDb, stopCluster } from "../harness.ts";

let db: TestDb;
let one: Instance;
const NONCE = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v";
const CODE = "code-00000000-0000-4000-8000-000000000001";

beforeAll(async () => {
  db = await database();
  one = await instance(db, "one", { areas: [area] });
});
afterAll(() => stopCluster(db, one));

/** The page as a browser opens it, on the accounts host: its status, where it sends the browser, and its text. */
async function open(query: string, path = "/oauth/return") {
  const r = await fetch(`http://127.0.0.1:${one.httpPort}${path}?${query}`, { redirect: "manual", headers: { host: `accounts.${BASE_DOMAIN}`, "sec-fetch-mode": "navigate" } });
  return { status: r.status, location: r.headers.get("location"), cache: r.headers.get("cache-control"), text: await r.text() };
}

/** Everything the instance writes to its log while `work` runs. */
async function logged(work: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => spyOn(console, m).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))));
  try {
    await work();
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return lines.join("\n");
}

const ORIGIN = "http://devbox.tail1234.ts.net:4790";
const WORKSPACE = new URL(returnPageFor(ORIGIN)).pathname;

test("the original and workspace return pages pass the query through unchanged", async () => {
  const query = `code=${CODE}&state=${returnState(NONCE, ORIGIN)}&scope=read%20write`;
  const log = await logged(async () => {
    for (const path of ["/oauth/return", WORKSPACE]) {
      const page = await open(query, path);
      expect(page.status).toBe(302);
      expect(page.location).toBe(`${ORIGIN}/oauth/callback?${query}`);
      expect(page.cache).toBe("no-store");
    }
    expect((await open(query, `${WORKSPACE}/more`)).status).toBe(404);
  });
  expect(log).not.toContain(CODE);
});

test("the workspace in the path must be valid and match the state", async () => {
  const other = returnState(NONCE, "http://other.local:4790");
  const log = await logged(async () => {
    for (const [path, query] of [
      [WORKSPACE, `state=${other}`],
      [WORKSPACE, `code=${CODE}&state=${other}`],
      [WORKSPACE, `code=${CODE}`],
      ["/oauth/return/garbage", `code=${CODE}&state=${returnState(NONCE, ORIGIN)}`],
    ] as const) {
      const page = await open(query, path);
      expect(page.status).toBe(400);
      expect(page.location).toBeNull();
      expect(page.text).toContain("Sign-in failed");
      expect(page.text).not.toContain(CODE);
    }
  });
  expect(log).not.toContain(CODE);
});

test("a state naming no private workspace is refused, and the code is neither shown nor logged", async () => {
  const forged = `${NONCE}.${Buffer.from("http://evil.example.com").toString("base64url")}`;
  const log = await logged(async () => {
    for (const query of [`code=${CODE}&state=${forged}`, `code=${CODE}`]) {
      const page = await open(query);
      expect(page.status).toBe(400);
      expect(page.location).toBeNull();
      expect(page.text).toContain("Sign-in failed");
      expect(page.text).not.toContain(CODE);
    }
  });
  expect(log).not.toContain(CODE);
});
