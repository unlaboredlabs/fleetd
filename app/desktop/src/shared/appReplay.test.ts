// The sender of a masked replay, over a real socket: when it asks and sends, as what, and when it no longer does.
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { AppReplay } from "./appReplay";
import type { AppAnalytics } from "./contracts";
import { analyticsKey } from "./metricsGrant";

const ended: Array<() => void> = [];
afterEach(() => {
  for (const end of ended.splice(0)) end();
});

const posthog = async (config: () => unknown = () => ({ sessionRecording: { endpoint: "/s/" } })) => {
  const asked: Array<{ url: string; headers: IncomingHttpHeaders; body: string }> = [];
  let hold: Promise<void> | undefined;
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part)).on("end", () => {
      const body = Buffer.concat(parts);
      asked.push({ url: req.url ?? "", headers: req.headers, body: body.length === 0 ? "" : gunzipSync(body).toString("utf8") });
      void (async () => {
        await hold;
        res.end(JSON.stringify(req.method === "GET" ? config() : {}));
      })();
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  ended.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const grant = {
    host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: `phc_${"0".repeat(43)}`,
    distinctId: "10000000-0000-4000-8000-000000000001", workspaceId: "20000000-0000-4000-8000-000000000002",
  } as unknown as AppAnalytics;
  return { asked, grant, hold: (until: Promise<void> | undefined) => (hold = until) };
};
const partOf = (grant: AppAnalytics, events = ['{"type":0}', '{"type":1}']) => ({
  key: analyticsKey(grant), session: "30000000-0000-7000-8000-000000000003", window: "40000000-0000-7000-8000-000000000004", events,
});

it("sends a part as PostHog's own recorder does, and names the web app's address from the desktop alone", async () => {
  for (const surface of ["web", "desktop"] as const) {
    const { asked, grant } = await posthog();
    const replay = new AppReplay(surface, () => grant);
    expect(await replay.send("one", partOf(grant))).toBe(true);
    expect(await replay.send("one", partOf(grant))).toBe(true);
    expect(asked.map((a) => a.url.replace(grant.token, "TOKEN"))).toEqual(["/array/TOKEN/config", "/s/?compression=gzip-js", "/s/?compression=gzip-js"]);
    for (const { headers } of asked) {
      expect(headers.origin).toBe(surface === "desktop" ? "https://app.fleetd.dev" : undefined);
      expect(headers.referer).toBeUndefined();
      expect(headers.cookie).toBeUndefined();
    }
    const [sent] = JSON.parse(asked[1]?.body ?? "") as Array<{ event: string; properties: Record<string, unknown> }>;
    expect(sent?.event).toBe("$snapshot");
    expect(sent?.properties).toEqual({
      token: grant.token, distinct_id: grant.distinctId, $session_id: partOf(grant).session, $window_id: partOf(grant).window,
      $lib: "web", $snapshot_source: "web", $snapshot_bytes: 20, $snapshot_data: [{ type: 0 }, { type: 1 }],
    });
  }
});

it("sends nothing without a live grant, for another person's or while the project records nothing", async () => {
  const { asked, grant } = await posthog(() => ({ sessionRecording: false }));
  expect(await new AppReplay("web", () => undefined).send("one", partOf(grant))).toBe(false);
  expect(await new AppReplay("web", () => grant).send("one", { ...partOf(grant), key: "someone.else" })).toBe(false);
  expect(asked).toEqual([]);
  expect(await new AppReplay("web", () => grant).send("one", partOf(grant))).toBe(false);
  expect(asked.map((a) => a.body)).toEqual([""]);
});

it("drops what waits when it is stopped, and fails quietly when PostHog is away", async () => {
  const { asked, grant, hold } = await posthog();
  const replay = new AppReplay("web", () => grant);
  let go: () => void = () => undefined;
  void hold(new Promise((resolve) => (go = resolve)));
  const waiting = [replay.send("one", partOf(grant)), replay.send("one", partOf(grant))];
  await expect.poll(() => asked.length).toBe(1);
  replay.stop();
  go();
  expect(await Promise.all(waiting)).toEqual([false, false]);
  expect(asked).toHaveLength(1);
  const away = { ...grant, host: "http://127.0.0.1:9" } as unknown as AppAnalytics;
  expect(await new AppReplay("desktop", () => away).send("one", partOf(away))).toBe(false);
});
