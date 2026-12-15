// A model endpoint's rule (shared/model_endpoint.ts): https anywhere, plain http only on the person's own network, and
// an https endpoint whose server speaks plain http said so plainly.
import { expect, test } from "bun:test";
import { endpointProblem } from "../src/shared/model_endpoint.ts";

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
