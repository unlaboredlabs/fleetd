import { GOOGLE_MODEL, geminiAnswer } from "./gemini.ts";
import type { SignIn } from "./program.ts";

// Each HTTP request crosses its own gate. Several can share the same connection. Only the fixed
// upstream socket can carry a request out of the VM, and the service supplies credentials there.
export function modelDoor(path: string | undefined, upstream: string, signIn: SignIn | undefined, allow: (request: Request) => Promise<boolean | string>, relay?: { url: string; token: string }, unready?: (why: { code: number; message: string }) => void) {
  return Bun.serve({
    ...(path ? { unix: path } : { hostname: "127.0.0.1", port: 0 }),
    async fetch(request, server) {
      if (!signIn || request.headers.get(signIn.header) !== signIn.value) {
        return new Response(null, { status: 403 });
      }
      server.timeout(request, 0);
      // Only a new message can resolve an edit conflict. Retrying this same call delays the warning.
      const allowed = await allow(request);
      if (allowed === false && signIn.grok) return Response.json({ error: { message: "A network issue interrupted the Grok response." } }, { status: 400 });
      if (allowed === false || request.signal.aborted) return new Response(null, { status: 409, headers: { "x-should-retry": "false" } });
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      if (typeof allowed === "string") {
        headers.delete("content-encoding");
        headers.delete("content-length");
      }
      // Only the checked stand-in goes on to the service, which replaces it with the real sign-in.
      for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) if (name !== signIn.header) headers.delete(name);
      for (const name of ["host", "connection", "transfer-encoding"]) headers.delete(name);
      // OpenCode's existing relay accounts for usage, steering and endpoint failures.
      if (relay) {
        headers.delete(signIn.header);
        headers.set("authorization", "Bearer " + relay.token);
      }
      const call = fetch((relay?.url ?? "http://localhost") + pathname + search, {
        unix: relay ? undefined : upstream, method: request.method, headers, body: typeof allowed === "string" ? allowed : request.body, redirect: "manual",
        signal: request.signal, timeout: false, decompress: false,
      });
      if (signIn.grok && pathname.endsWith("/responses")) {
        const response = await call;
        if (response.ok) return response;
        // A 400 ends Grok's own retry loop. Keep the provider's refusal for ACP.
        const text = await response.text();
        let message = text;
        try { message = JSON.parse(text).error.message; } catch {}
        return Response.json({ error: { message: message || "Grok refused the request." } }, { status: 400 });
      }
      if (!signIn.google && signIn.header !== "x-goog-api-key") return call;
      const answer = await geminiAnswer(call, pathname.endsWith(":streamGenerateContent"), request.signal, signIn.google);
      if (signIn.google && !answer.ok && answer.status !== 404 && !GOOGLE_MODEL.test(pathname)) {
        try {
          const { error } = JSON.parse(await answer.clone().text()) as { error: { code: number; message: string } };
          if (error.message) unready?.(error);
        } catch {}
      }
      return answer;
    },
    error: () => new Response("Could not save this step or reach the model.", { status: 502 }),
  });
}
