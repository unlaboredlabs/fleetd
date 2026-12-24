import { afterAll, expect, test } from "bun:test";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { VERSION } from "../src/shared/version.ts";
import { hubHome, insertKey } from "./helpers.ts";

const home = hubHome();
const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
const server = serve(hub, tools, 0);
const base = `http://127.0.0.1:${server.port}`;
afterAll(async () => {
  await stop(server);
  hub.db.close();
  home.done();
});

test("/mcp checks the key on every request", async () => {
  const none = await fetch(`${base}/mcp`, { method: "POST" });
  expect(none.status).toBe(401);
  expect(none.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
  expect(await none.json()).toEqual({
    code: "forbidden",
    message: "The MCP endpoint needs an agent key.",
    fix: "Send Authorization: Bearer fld_… (create one with fleetd workspace key create).",
  });
  const unknown = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer fld_${"a".repeat(52)}` } });
  expect(unknown.status).toBe(401);
  expect(((await unknown.json()) as { message: string }).message).toBe("unknown agent key");

  const key = insertKey(hub.db, [{ role: "read", machines: "*" }]);
  const known = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${key}` } });
  // Past the key check: a POST without a JSON body is the endpoint's own 415 (test/mcp.test.ts).
  expect(known.status).toBe(415);
  hub.db.conn.run("UPDATE agent_keys SET revoked_ms = 1");
  const revoked = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${key}` } });
  expect(revoked.status).toBe(401);
  expect(((await revoked.json()) as { message: string }).message).toBe(`agent key ${key.slice(0, 10)} was revoked`);
});

test("a browser at the workspace's address gets one plain page: it runs, and where the app is, nothing else", async () => {
  const res = await fetch(`${base}/`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");
  const html = await res.text();
  expect(html).toContain("This fleetd workspace is running");
  expect(html).toContain('href="https://fleetd.sh/docs/install"');
  // Anyone who can reach the port reads it: no version, name or path of this workspace.
  expect(html).not.toContain(VERSION);
  expect(html).not.toContain(home.dir);
  expect((await fetch(`${base}/nothing-here`)).status).toBe(404);
});
