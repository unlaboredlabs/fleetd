// `fleetd init`'s Connect GitHub (cli/github_app.ts) serves the trip's pages on a loopback port. Its first page holds
// the state GitHub's answer must carry: with it, `/created?state=…&code=…` makes the hub take any GitHub App's code as
// the workspace's own. A page of another site whose name was pointed at 127.0.0.1 (DNS rebinding) reaches that port
// under the site's own name, so the port answers only under this machine's.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { githubOneTrip } from "../../src/cli/github_app.ts";
import { seedHubDb } from "../helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** GET `path` on the trip's port, as a browser that reached it under the name `host`. */
const read = (url: string, host: string, path = "/") =>
  new Promise<{ status: number; page: string }>((resolve, reject) => {
    const { port } = new URL(url);
    get({ host: "127.0.0.1", port, path, headers: { host: `${host}:${port}` } }, (res) => {
      let page = "";
      res.on("data", (chunk: Buffer) => (page += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, page }));
    }).on("error", reject);
  });

test("the trip's port answers only under this machine's own names, never a site's pointed at 127.0.0.1", async () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "fleetd-trip-host-"));
  dirs.push(home);
  seedHubDb(home);
  let opened: (url: string) => void = () => {};
  const url = new Promise<string>((resolve) => (opened = resolve));
  const trip = githubOneTrip(home, {
    interactive: false,
    say: () => {},
    open: (u) => {
      opened(u);
      return true;
    },
    waitMs: 15_000,
    name: "fleetd on devbox",
  });
  const at = await Promise.race([url, trip.then((t) => Promise.reject(new Error(JSON.stringify(t))))]);
  const rebound = await read(at, "rebound.example");
  expect(rebound.status).toBe(404);
  expect(rebound.page).not.toContain("state=");
  const own = await read(at, "127.0.0.1");
  expect(own.status).toBe(200);
  expect(own.page).toContain("?state=");
  // The person cancelling on GitHub ends it, at the trip's own address alone.
  expect((await read(at, "rebound.example", "/github/callback?error=access_denied")).status).toBe(404);
  expect((await read(at, "localhost", "/github/callback?error=access_denied")).status).toBe(200);
  expect(await trip).toMatchObject({ ok: false, line: "The sign-in was cancelled on GitHub." });
}, 20_000);
