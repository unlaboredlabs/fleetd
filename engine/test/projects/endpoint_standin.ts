// A stand-in model endpoint on loopback, over TLS: what it speaks, lists and takes for a key is the test's. The guarded
// fetch lets its address through by its own test seam alone (`letThrough`).
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import type { Instance } from "../../src/instance.ts";
import { identity } from "../../src/tls.ts";

export const KEY = "sk-marked-endpoint-key-7781";
export const HOST = "models.example.com";
const PATHS: Record<string, [string, object]> = {
  "/v1/chat/completions": ["chat", { choices: [{ message: { content: "OK" } }] }],
  "/v1/responses": ["responses", { object: "response", output: [] }],
  "/v1/messages": ["messages", { type: "message", content: [] }],
};
/** What a list says of a model an agent can run on. */
export const BIG = { context_length: 200_000, supported_parameters: ["tools", "reasoning"], reasoning: { supported_efforts: ["low", "high"] }, pricing: { prompt: "0.000001", completion: "0.000002" } };

const plain = () => ({
  kinds: ["chat"] as string[], models: [{ id: "acme/big", ...BIG }, { id: "acme/small", context_length: 8_000 }] as object[] | undefined,
  key: KEY as string | undefined, status: 0, location: "", calls: [] as string[], hold: undefined as Promise<void> | undefined,
  /** What its name resolves to. */
  resolve: async () => ["127.0.0.1"],
});

export function standInEndpoint() {
  const tls = identity(crypto.randomUUID(), HOST);
  const api = plain();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: { key: tls.key, cert: tls.cert },
    async fetch(req) {
      const asked = new URL(req.url).pathname;
      api.calls.push(asked);
      // It answers at a second address of the same host too.
      const path = asked.replace(/^\/v2\//, "/v1/");
      await api.hold;
      if (api.location) return new Response("", { status: 302, headers: { location: api.location } });
      if (api.status) return Response.json({ error: { message: "no" } }, { status: api.status });
      const given = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace("Bearer ", "");
      if (api.key !== undefined && given !== api.key) return Response.json({ error: { message: `bad key ${given}` } }, { status: 401 });
      if (path === "/v1/models") return api.models === undefined ? new Response("", { status: 404 }) : Response.json({ data: api.models });
      const at = PATHS[path];
      return at && api.kinds.includes(at[0]) ? Response.json(at[1]) : new Response("", { status: 404 });
    },
  });
  return {
    api, server, tls,
    port: server.port!,
    address: `https://${HOST}:${server.port}/v1`,
    reset: () => void Object.assign(api, plain()),
    letThrough: (on: Instance) => void Object.assign(fetchSeam(on.service), { resolve: () => api.resolve(), allow: (ip: string) => ip === "127.0.0.1", ca: tls.ca }),
    stop: () => server.stop(true),
  };
}
