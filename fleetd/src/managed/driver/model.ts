// Each HTTP request crosses its own gate. Several can share the same connection. Only the fixed
// upstream socket can carry a request out of the VM, and the service supplies credentials there.
export function modelDoor(path: string, upstream: string, word: string, allow: (request: Request) => Promise<boolean>) {
  return Bun.serve({
    unix: path,
    async fetch(request, server) {
      if (request.headers.get("authorization") !== `Bearer ${word}` && request.headers.get("x-api-key") !== word) {
        return new Response(null, { status: 403 });
      }
      server.timeout(request, 0);
      if (!await allow(request) || request.signal.aborted) return new Response(null, { status: 409 });
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      for (const name of ["authorization", "x-api-key", "host", "connection", "transfer-encoding"]) headers.delete(name);
      return fetch("http://localhost" + pathname + search, {
        unix: upstream, method: request.method, headers, body: request.body, redirect: "manual",
        signal: request.signal, timeout: false, decompress: false,
      });
    },
    error: () => new Response("Could not save this step or reach the model.", { status: 502 }),
  });
}
