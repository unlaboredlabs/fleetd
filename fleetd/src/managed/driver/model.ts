import type { SignIn } from "./program.ts";

// Each HTTP request crosses its own gate. Several can share the same connection. Only the fixed
// upstream socket can carry a request out of the VM, and the service supplies credentials there.
export function modelDoor(path: string, upstream: string, signIn: SignIn | undefined, allow: (request: Request) => Promise<boolean>) {
  return Bun.serve({
    unix: path,
    async fetch(request, server) {
      if (!signIn || request.headers.get(signIn.header) !== signIn.value) {
        return new Response(null, { status: 403 });
      }
      server.timeout(request, 0);
      // Only a new message can resolve an edit conflict. Retrying this same call delays the warning.
      if (!await allow(request) || request.signal.aborted) return new Response(null, { status: 409, headers: { "x-should-retry": "false" } });
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      // Only the checked stand-in goes on to the service, which replaces it with the real sign-in.
      for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) if (name !== signIn.header) headers.delete(name);
      for (const name of ["host", "connection", "transfer-encoding"]) headers.delete(name);
      return fetch("http://localhost" + pathname + search, {
        unix: upstream, method: request.method, headers, body: request.body, redirect: "manual",
        signal: request.signal, timeout: false, decompress: false,
      });
    },
    error: () => new Response("Could not save this step or reach the model.", { status: 502 }),
  });
}
