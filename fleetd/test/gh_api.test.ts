// `gh api` answered in the workspace's process (hub/train/gh_api.ts): the calls the workspace makes read as gh reads
// them, the request is gh's, and the answer prints as gh prints it, against stand-in GitHubs on loopback.
import { afterAll, expect, test } from "bun:test";
import { parseApi, runApi } from "../src/hub/train/gh_api.ts";
import { httpAnswer } from "../src/hub/train/github.ts";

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
    const json = { "content-type": "application/json; charset=utf-8" };
    if (url.pathname === "/repos/o/r") {
      if (req.headers.get("if-none-match") === '"e1"') return new Response(null, { status: 304, headers: { etag: '"e1"' } });
      return new Response('{"name":"r"}', { headers: { ...json, etag: '"e1"', "x-ratelimit-remaining": "4999" } });
    }
    if (url.pathname === "/repos/o/r/pulls/9") return new Response('{"message":"Not Found","status":"404"}', { status: 404, headers: json });
    if (url.pathname === "/graphql") return new Response('{"data":{"repository":null},"errors":[{"message":"Could not resolve"},{"message":"and more"}]}', { headers: json });
    if (url.pathname === "/repos/o/r/actions/jobs/1/logs") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/blob?sig=x` } });
    if (url.pathname === "/repos/o/r/issues/1/comments") return new Response('{"id":5}', { status: 201, headers: json });
    return new Response("{}", { headers: json });
  },
});
const api = `http://127.0.0.1:${github.port}/`;
afterAll(() => {
  github.stop(true);
  other.stop(true);
});

const J = "Accept: application/vnd.github+json";

test("the workspace's gh api calls read as gh reads them; anything else is left to gh", () => {
  expect(parseApi(["api", "-i", "-X", "GET", "-H", J, "repos/o/r/pulls/1", "-H", 'If-None-Match: "x"'])).toEqual({
    method: "GET",
    path: "repos/o/r/pulls/1",
    headers: [["Accept", "application/vnd.github+json"], ["If-None-Match", '"x"']],
    fields: [],
    include: true,
  });
  // gh's defaults: a field or a graphql path makes it a POST; -F types true, false, null and integers.
  expect(parseApi(["api", "repos/o/r/issues/1/comments", "-f", "body=a=b", "-F", "draft=true", "-F", "n=10", "-F", "x=null", "-F", "s=1.5"])).toMatchObject({
    method: "POST",
    fields: [["body", "a=b"], ["draft", true], ["n", 10], ["x", null], ["s", "1.5"]],
    include: false,
  });
  expect(parseApi(["api", "graphql", "-f", "query=q"])?.method).toBe("POST");
  expect(parseApi(["api", "user"])?.method).toBe("GET");
  expect(parseApi(["api", "-i", "-X", "PUT", "-H", J, "repos/o/r/rules", "--input", "/f.json"])).toMatchObject({ method: "PUT", input: "/f.json" });
  expect(parseApi(["api", "-X", "GET", "-H", J, "repos/o/r/actions/jobs/1/logs", "--allow-escape-sequences"])?.path).toBe("repos/o/r/actions/jobs/1/logs");
  // What gh reads its own way runs gh.
  for (const args of [
    ["pr", "update-branch", "1", "--repo", "o/r"],
    ["api", "repos/o/r", "--paginate"],
    ["api", "repos/o/r", "--jq", ".name"],
    ["api", "repos/o/r", "-f", "labels[]=a"],
    ["api", "repos/o/r", "-F", "body=@file.md"],
    ["api", "repos/o/r", "-F", "owner={owner}"],
    ["api", "repos/{owner}/{repo}"],
    ["api", "repos/o/r", "--input", "-"],
    ["api", "a", "b"],
  ]) {
    expect(parseApi(args)).toBeUndefined();
  }
});

test("an answer prints as gh prints it: -i's head, a 304 and a 404 exit 1 with gh's words", async () => {
  const ok = await runApi(parseApi(["api", "-i", "-X", "GET", "-H", J, "repos/o/r"])!, "T", api);
  const a = httpAnswer(ok.stdout);
  expect([ok.exitCode, ok.stderr, a.status, a.headers.get("etag"), a.headers.get("x-ratelimit-remaining"), a.body]).toEqual([0, "", 200, '"e1"', "4999", '{"name":"r"}']);
  expect(ok.stdout.startsWith("HTTP/2.0 200 OK\n")).toBe(true);

  const same = await runApi(parseApi(["api", "-i", "-X", "GET", "-H", J, "repos/o/r", "-H", 'If-None-Match: "e1"'])!, "T", api);
  expect([same.exitCode, same.stderr, httpAnswer(same.stdout).status]).toEqual([1, "gh: HTTP 304\n", 304]);

  const missing = await runApi(parseApi(["api", "-i", "-X", "GET", "-H", J, "repos/o/r/pulls/9"])!, "T", api);
  expect([missing.exitCode, missing.stderr, httpAnswer(missing.stdout).body]).toEqual([1, "gh: Not Found (HTTP 404)\n", '{"message":"Not Found","status":"404"}']);

  // Without -i, only the body.
  const plain = await runApi(parseApi(["api", "repos/o/r/issues/1/comments", "-f", "body=x"])!, "T", api);
  expect([plain.exitCode, plain.stdout]).toEqual([0, '{"id":5}']);
});

test("a redirect to another host is followed without the token, and the answer's byte order mark stays", async () => {
  seen.length = 0;
  const out = await runApi(parseApi(["api", "-X", "GET", "-H", J, "repos/o/r/actions/jobs/1/logs", "--allow-escape-sequences"])!, "SECRET", api);
  expect([out.exitCode, out.stdout]).toEqual([0, "﻿2026 a log line\n"]);
  expect(seen.map((s) => [new URL(s.url).pathname, s.headers.get("authorization")])).toEqual([
    ["/repos/o/r/actions/jobs/1/logs", "token SECRET"],
    ["/blob", null],
  ]);
});

