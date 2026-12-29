import { expect, test } from "bun:test";
import { once } from "node:events";
import net from "node:net";
import { startHttpFront } from "../src/http_front.ts";

const hostname = "127.0.0.1";
const post = "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\n";
const get = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
const answer = "HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nanswered";

async function through(socket: net.Socket, end: string) {
  let text = "";
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    text += chunk.toString();
    if (text.endsWith(end)) return text;
  }
  throw new Error("connection closed before the message ended");
}

// The connection to the service proves the listener has taken the headers, even before it forwards a byte.
async function request(start: string) {
  const service = net.createServer().listen(0, hostname);
  await once(service, "listening");
  const front = await startHttpFront({ hostname, port: 0 }, (service.address() as net.AddressInfo).port);
  const client = net.connect(front.port, hostname);
  client.write(start);
  const [upstream] = (await once(service, "connection")) as [net.Socket];
  return {
    front, client, upstream, service,
    close() {
      client.destroy();
      upstream.destroy();
      service.close();
    },
  };
}

test("headers alone don't hold a stop for the full answer time when the wait for the first byte is shorter", async () => {
  const { front, close } = await request(post);
  try {
    const at = performance.now();
    await front.stop(1_500, 100);
    expect(performance.now() - at).toBeLessThan(1_000);
  } finally {
    close();
  }
});

test("an upload that starts during the stop can finish after the wait for the first byte", async () => {
  const { front, client, upstream, close } = await request(post);
  try {
    const stopped = front.stop(2_000, 200);
    client.write("ab");
    await Bun.sleep(350);
    client.write("cd");
    expect(await through(upstream, "abcd")).toEndWith("\r\n\r\nabcd");
    upstream.write(answer);
    expect(await through(client, "answered")).toStartWith("HTTP/1.1 200");
    await stopped;
  } finally {
    close();
  }
});

test("a request already at the service gets its whole answer", async () => {
  const { front, client, upstream, close } = await request(get);
  try {
    await through(upstream, "\r\n\r\n");
    const stopped = front.stop(2_000, 50);
    await Bun.sleep(150);
    upstream.write(answer);
    expect(await through(client, "answered")).toStartWith("HTTP/1.1 200");
    await stopped;
  } finally {
    close();
  }
});

test("by default a kept connection can make another request while the stop waits for a body", async () => {
  const { front, client, upstream, service, close } = await request(get);
  const upload = net.connect(front.port, hostname);
  try {
    await through(upstream, "\r\n\r\n");
    upload.write(post);
    const [other] = (await once(service, "connection")) as [net.Socket];
    const stopped = front.stop(2_000);
    upstream.write(answer);
    await through(client, "answered");
    client.write(get);
    await through(upstream, "\r\n\r\n");
    upload.write("abcd");
    await through(other, "abcd");
    other.write(answer);
    await through(upload, "answered");
    upstream.write(answer);
    expect(await through(client, "answered")).toStartWith("HTTP/1.1 200");
    await stopped;
  } finally {
    upload.destroy();
    close();
  }
});

test("while the service leaves, each answer closes its connection, one begun before included, and an unused one closes at the end", async () => {
  const slow = Promise.withResolvers<void>();
  const service = Bun.serve({
    hostname,
    port: 0,
    fetch: async (req) => {
      if (!req.url.endsWith("/slow")) return new Response("answered");
      return new Response(
        new ReadableStream({
          async start(out) {
            out.enqueue("begun ");
            await slow.promise;
            out.enqueue("answered");
            out.close();
          },
        }),
      );
    },
  });
  const front = await startHttpFront({ hostname, port: 0 }, service.port as number);
  const dial = () => {
    const socket = net.connect(front.port, hostname);
    const got = { text: "", closed: false };
    socket.on("data", (chunk) => (got.text += chunk.toString()));
    socket.on("close", () => (got.closed = true));
    return { socket, got, ask: (path = "/") => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`) };
  };
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 2_000; !done(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("not within 2 s");
  };
  const [idle, used, begun] = [dial(), dial(), dial()];
  try {
    idle.ask();
    used.ask();
    begun.ask("/slow");
    await until(() => idle.got.text.includes("answered") && used.got.text.includes("answered") && begun.got.text.includes("begun"));
    const left = Promise.withResolvers<void>();
    const leaving = front.leave(left.promise);
    used.got.text = "";
    used.ask();
    await until(() => used.got.closed);
    expect(used.got.text.toLowerCase()).toContain("connection: close");
    expect(used.got.text).toContain("answered");
    expect(begun.got.closed).toBe(false);
    slow.resolve();
    await until(() => begun.got.closed);
    expect(begun.got.text).toContain("answered");
    expect(idle.got.closed).toBe(false);
    left.resolve();
    await leaving;
    await until(() => idle.got.closed);
  } finally {
    for (const { socket } of [idle, used, begun]) socket.destroy();
    await front.stop();
    service.stop(true);
  }
});
