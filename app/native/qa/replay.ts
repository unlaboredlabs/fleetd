// A made-up workspace out of one of today's own fixtures (app/desktop/fixtures/<name>.json), answered over the real
// protocol: the native app pairs with it and shows the very data today's app shows with FLEETD_FIXTURE=<name>.
//
//   bun app/native/qa/replay.ts <fixture> [port]
import { resolve } from "node:path";
import { FixtureSource, loadFixture, type FixtureFile } from "../../desktop/src/main/hub/fixture.ts";
import type { HubFrame } from "../../desktop/src/shared/hub.ts";

const fixtures = resolve(import.meta.dir, "../../desktop/fixtures");
// What the fixture has no answer for is refused as today's app is refused it; saying so each time drowns the rest.
console.warn = () => undefined;
const code = "QAQA-2345";

/** Its times as far from now as they are from the fixture's own clock, so "3 min ago" reads the same. */
const moved = (file: FixtureFile): FixtureFile => {
  const by = Date.now() - Date.parse(file.now);
  const move = (value: unknown): unknown => {
    if (typeof value === "string") return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/u.test(value) ? new Date(Date.parse(value) + by).toISOString() : value;
    if (Array.isArray(value)) return value.map(move);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, move(v)]));
    return value;
  };
  return move(file) as FixtureFile;
};

/** What the app asked for, in the order it asked. */
export type Asked = { tool: string; input: unknown };

/** What an app says besides its calls, and the way to say something back. */
export type Hear = (said: { t: string; session?: string; on?: boolean; seq?: number }, send: (frame: string) => void) => void;

/** `change` edits the fixture first, for a step no fixture has; `hear` is told all that isn't a call. */
export const replay = (name: string, { port = 0, change, hear }: { port?: number; change?: (file: FixtureFile) => void; hear?: Hear } = {}) => {
  const file = moved(loadFixture(name, fixtures));
  // Today's app takes a workspace without this answer for one from before people; this app needs one that has them.
  if (!file.calls.some((c) => c.tool === "hub_info")) file.calls.push({ tool: "hub_info", outcome: { ok: true, output: { version: "1.0.0", protocol: 1, busy: [], admin: true } } });
  change?.(file);
  const asked: Asked[] = [];
  const lines = new Set<{ close: (code?: number, why?: string) => void }>();
  const live = file.state.phase === "live" ? file.state : { protocol: 1, version: "1.0.0", features: [] as string[] };
  const server = Bun.serve<{ source?: FixtureSource }>({
    hostname: "127.0.0.1",
    port,
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/healthz") return Response.json({ ok: true, version: live.version ?? "1.0.0", protocol: live.protocol });
      if (pathname === "/pair") return Response.json({ key: "made-up", keyId: "key_fx7qa2m4", hubName: "laptop" });
      if (pathname === "/app" && server.upgrade(request, { data: {} })) return undefined;
      return new Response(null, { status: 404 });
    },
    websocket: {
      open(ws) {
        lines.add(ws);
        const send = (frame: unknown) => void ws.send(JSON.stringify(frame));
        ws.data.source = new FixtureSource(file, (frame: HubFrame) => {
          if (frame.t === "snapshot") send({ t: "snapshot", ...frame.snapshot });
          else if (frame.t === "event") send({ t: "event", ...frame.event });
          else if (frame.t === "live") send({ t: "live", ...frame.frame });
          else if (frame.t === "chat_delta") send({ t: "chat_delta", ...frame.delta });
          else if (frame.t === "browser_frame") send({ t: "browser_frame", ...frame.frame });
          else if (frame.t === "screen_thumb") send({ t: "screen_thumb", ...frame.thumb });
          else if (frame.t === "error") send({ t: "error", ...frame.error });
        });
      },
      close(ws) {
        lines.delete(ws);
        ws.data.source?.stop();
      },
      message(ws, text) {
        const { source } = ws.data;
        const said = JSON.parse(String(text)) as { t: string; id?: string; tool?: string; input?: unknown; session?: string; on?: boolean };
        if (source === undefined) return;
        const send = (frame: unknown) => void ws.send(JSON.stringify(frame));
        if (said.t !== "call") hear?.(said, (frame) => void ws.send(frame));
        if (said.t === "auth") send({ t: "ready", protocol: live.protocol, version: live.version, features: (live.features ?? []).filter((f) => f !== "deflate") });
        else if (said.t === "snapshot") source.resync();
        else if (said.t === "browser_watch") source.watch(said.session ?? null);
        else if (said.t === "screen_thumbs") source.thumbs(said.on === true);
        else if (said.t === "call") {
          const request = { tool: said.tool ?? "", input: said.input };
          asked.push(request);
          void source.call(request as Parameters<FixtureSource["call"]>[0]).then((outcome) => {
            send(outcome.ok ? { t: "result", id: said.id, output: outcome.output } : { t: "error", id: said.id, ...outcome.error });
          });
        }
      },
    },
  });
  return {
    url: `http://127.0.0.1:${String(server.port)}`,
    code,
    asked,
    /** Every line cut, as a workspace that goes away; the app dials again by itself. */
    cut: () => {
      for (const line of lines) line.close(1001, "going away");
    },
    stop: () => server.stop(true),
  };
};

if (import.meta.main) {
  const [name, port] = process.argv.slice(2);
  if (name === undefined) throw new Error("replay.ts <fixture> [port]");
  const hub = replay(name, { port: Number(port ?? 0) });
  console.log(`${hub.url} with the code ${hub.code}`);
}
