// What the gateway reads of tailscaled and may dial is the service's own: held to what it must do.
import { expect, test } from "bun:test";
import * as ours from "../../src/tailnet/wire.ts";
import { modelDestination } from "../../src/tailnet/destination.ts";

test("the same Funnel URL stays private on its own tailnet, including during a gateway restart", () => {
  const url = new URL("https://model.example.ts.net.:8443");
  const route = (status: string, suffix?: string) => modelDestination(url, { state: { status }, suffix });
  expect(route("off")).toBe("funnel");
  expect(route("connected", "other.ts.net")).toBe("funnel");
  expect(route("connected", "EXAMPLE.ts.net.")).toBe("tailnet");
  expect(route("connected", "model.example.ts.net")).toBe("tailnet");
  expect(route("connected")).toBe("tailnet");
  expect(route("starting")).toBe("tailnet");
});

test("a dial reaches the netmap's peers only, never the gateway itself", () => {
  const st = {
    Self: { DNSName: "gateway.example.ts.net.", TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::70"] },
    Peer: { a: { DNSName: "peer.example.ts.net.", TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0:0::1"] }, b: { DNSName: "gateway.example.ts.net.", TailscaleIPs: ["100.64.0.1"] } },
  };
  const p = ours.peersOf(st);
  expect({ ips: [...p.ips], names: [...p.names] }).toEqual({ ips: ["100.64.0.2", "fd7a:115c:a1e0::1"], names: ["peer.example.ts.net"] });
  const reached = ["100.64.0.2", "fd7a:115c:a1e0::1", "[fd7a:115c:a1e0:0:0:0:0:1]", "PEER.example.ts.net."];
  const refused = ["100.64.0.1", "gateway.example.ts.net", "127.0.0.1"];
  for (const h of reached) expect([h, ours.isPeer(p, h)]).toEqual([h, true]);
  for (const h of refused) expect([h, ours.isPeer(p, h)]).toEqual([h, false]);
});
