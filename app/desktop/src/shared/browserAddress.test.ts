import { expect, test } from "vitest";
import { choiceOf, nowLine, proxyAddress, proxyShown, proxyUrlProblem } from "./browserAddress";

test("a pasted proxy URL: http, https or socks5, a host and a port, credentials optional, nothing after the port", () => {
  for (const ok of ["http://user:pa%40ss@proxy.example.com:8080", "https://proxy.example.com:443/", "https://proxy.example.com", "http://proxy.example.com:443", "socks5://u:p@10.0.0.1:1080", " http://p.example:3128 ", "http://p.example:65535"]) {
    expect(proxyUrlProblem(ok), ok).toBeUndefined();
  }
  expect(proxyUrlProblem("")).toBe("Paste the proxy's URL.");
  expect(proxyUrlProblem("proxy.example.com:8080")).toContain("starts with http://");
  expect(proxyUrlProblem("ftp://proxy.example.com:21")).toContain("starts with http://");
  // fleetd's computers reach a proxy only on 443 or 1024 to 65535: http's default port, 80, isn't one.
  for (const port of ["http://proxy.example.com", "http://proxy.example.com:80", "socks5://proxy.example.com:1023", "https://proxy.example.com:22"]) {
    expect(proxyUrlProblem(port), port).toBe("fleetd reaches a proxy on port 443 or 1024 to 65535: paste its URL with one, as http://user:password@host:port.");
  }
  expect(proxyUrlProblem("socks5://proxy.example.com")).toContain("names no port");
  expect(proxyUrlProblem("http://proxy.example.com:8080/path")).toContain("no path");
  expect(proxyUrlProblem("http://:secret@proxy.example.com:8080")).toContain("no user name");
  // A refusal never says the password back.
  expect(proxyUrlProblem("http://u:hunter2@proxy.example.com/x")).not.toContain("hunter2");
});

test("the line under the choice says how browsers go out now", () => {
  const base = { hubBoxKey: "k", machines: [] };
  expect(nowLine({ ...base, mode: "off" })).toBe("Browsers go out from fleetd's computers' own addresses.");
  expect(nowLine({ ...base, mode: "machine", machineId: "studio", machineName: "Studio Mac", machineOnline: true })).toBe("Browsers go out through Studio Mac.");
  expect(nowLine({ ...base, mode: "machine", machineId: "studio", machineName: "Studio Mac", machineOnline: false })).toContain("Studio Mac is offline");
  expect(nowLine({ ...base, mode: "proxy", proxy: { scheme: "http", host: "proxy.example.com", port: 8080 } })).toBe("Browsers go out through your proxy at proxy.example.com:8080.");
  // The workspace sends an IPv6 host bare: the page brackets it, so the port doesn't read as part of the address.
  const v6 = { scheme: "http", host: "2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd", port: 28473 };
  expect(nowLine({ ...base, mode: "proxy", proxy: v6 })).toBe("Browsers go out through your proxy at [2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd]:28473.");
  expect(proxyShown(v6)).toBe("http://[2a02:a46c:fae8:0:3a05:25ff:fe3a:f7bd]:28473");
  expect(proxyAddress({ host: "[::1]", port: 1080 })).toBe("[::1]:1080");
  expect(proxyAddress({ host: "10.0.0.1", port: 1080 })).toBe("10.0.0.1:1080");
  expect(choiceOf({ mode: "satellite" })).toBe("off");
});
