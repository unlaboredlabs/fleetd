// A model endpoint's rule (shared/model_endpoint.ts): https anywhere, plain http only on the person's own network, and
// an https endpoint whose server speaks plain http said so plainly.
import { expect, test } from "bun:test";
import { endpointProblem, tlsMismatch } from "../src/shared/model_endpoint.ts";
import { unanswered } from "../src/node/actions/accounts.ts";

test("plain http only on this machine, a LAN or a tailnet; https anywhere", () => {
  const own = [
    "http://devbox.tail1234.ts.net:8317/v1",
    "http://100.64.0.1/v1",
    "http://100.127.255.254/v1",
    "http://10.1.2.3:8080",
    "http://172.16.0.1",
    "http://172.31.255.255",
    "http://192.168.1.20/v1",
    "http://[fd7a:115c:a1e0::1]:8317/v1",
    "http://[fc00::1]/v1",
    "http://devbox.local/v1",
    "http://gw.internal/v1",
    "http://gpu.lan/v1",
    "http://devbox:8317/v1",
    "http://localhost:8080/v1",
    "http://127.0.0.1/v1",
    "http://[::1]/v1",
    "https://example.com/v1",
  ];
  expect(own.filter((e) => endpointProblem(e) !== undefined)).toEqual([]);
  const internet = ["http://example.com", "http://8.8.8.8/v1", "http://100.128.0.1/v1", "http://172.32.0.1", "http://[2001:db8::1]/v1", "http://ts.net.example.com/v1", "http://local.example.com/v1"];
  for (const e of internet) expect(endpointProblem(e)).toStartWith("must start with https://");
  expect(endpointProblem("ftp://devbox.local")).toBe("must start with https:// or http://");
  expect(endpointProblem("devbox:8317")).toBeDefined();
  expect(endpointProblem("https://a b")).toBe("must be at most 500 characters, no spaces");
  expect(endpointProblem(`https://x.example/${"a".repeat(500)}`)).toBe("must be at most 500 characters, no spaces");
});

test("an https endpoint that speaks plain http says to try http://, by its port", async () => {
  const bun = "EPROTO: The TLS handshake failed. Does the server speak TLS on this port?";
  expect(tlsMismatch("https://devbox.tail1234.ts.net:8317/v1", bun)).toBe("This server doesn't speak https on port 8317. Try http://devbox.tail1234.ts.net:8317/v1 instead.");
  expect(tlsMismatch("https://devbox.local/v1", "error:0A00010B:SSL routines::wrong version number")).toBe("This server doesn't speak https on port 443. Try http://devbox.local/v1 instead.");
  // On the internet http:// is refused, so it isn't offered.
  expect(tlsMismatch("https://gw.example:8317/v1", bun)).toBe("This server doesn't speak https on port 8317. Check the endpoint's port: one on the internet must speak https.");
  expect(tlsMismatch("http://devbox.local/v1", bun)).toBeUndefined();
  expect(tlsMismatch("https://devbox.local/v1", "ECONNREFUSED")).toBeUndefined();
  // What the node's Test says, for Bun's real error against a server speaking plain http.
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  try {
    const base = `https://127.0.0.1:${server.port}/v1`;
    const error = await fetch(`${base}/models`).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(unanswered(base, base, error)).toBe(`This server doesn't speak https on port ${server.port}. Try http://127.0.0.1:${server.port}/v1 instead.`);
    expect(unanswered(base, base, new Error("ECONNREFUSED"))).toBe(`${base} didn't answer: ECONNREFUSED`);
  } finally {
    server.stop(true);
  }
});
