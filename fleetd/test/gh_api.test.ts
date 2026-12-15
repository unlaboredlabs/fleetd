import { afterAll, expect, test } from "bun:test";
import { parseApi, runApi } from "../src/hub/train/gh_api.ts";

type Seen = { method: string; url: string; headers: Headers; body: string };
const seen: Seen[] = [];
const other = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: await req.text() });
    return new Response("﻿2026 a log line\n", { headers: { "content-type": "text/plain" } });
  },
});
const github = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    const url = new URL(req.url);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: await req.text() });
    if (url.pathname === "/repos/o/r/actions/jobs/1/logs") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/blob?sig=x` } });
    return new Response(null, { status: 404 });
  },
});
const api = `http://127.0.0.1:${github.port}/`;
afterAll(() => {
  github.stop(true);
  other.stop(true);
});

const J = "Accept: application/vnd.github+json";

test("a redirect to another host is followed without the token, and the answer's byte order mark stays", async () => {
  seen.length = 0;
  const out = await runApi(parseApi(["api", "-X", "GET", "-H", J, "repos/o/r/actions/jobs/1/logs", "--allow-escape-sequences"])!, "SECRET", api);
  expect([out.exitCode, out.stdout]).toEqual([0, "﻿2026 a log line\n"]);
  expect(seen.map((s) => [new URL(s.url).pathname, s.headers.get("authorization")])).toEqual([
    ["/repos/o/r/actions/jobs/1/logs", "token SECRET"],
    ["/blob", null],
  ]);
});

