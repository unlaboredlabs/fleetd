import { expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { AUTH_ENV, HOME_ENV, spec, speedOn, spawnEnv } from "../../src/node/runner/codex_spec.ts";
import { Masker } from "../../src/node/mask.ts";
import { openaiRelay, startKeyRelay } from "../../src/node/runner/host/openai_relay.ts";

const model = "gpt-6.3-astra";
const launch = (endpoint: string) => spec({
  model, cwd: "/devbox", stateFile: "/devbox/thread", effort: "high", speed: "ultrafast", apiKey: true, endpoint,
  approval: false, deny: [], ask: [], allow: [], addDirs: [], mcpConfig: "{}",
});
const turn = (name = model) => ({ method: "POST", body: JSON.stringify({ model: name, input: [] }) });

test("only the selected endpoint receives the workspace key, never Codex, bot commands or a redirect", async () => {
  const received: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request): Promise<Response> {
      received.push(`${new URL(request.url).pathname} ${request.headers.get("authorization")} ${JSON.parse(await request.text()).service_tier}`);
      if (received.length === 1) return Response.redirect(`${upstream.url}other`);
      return Response.json({ error: { message: "Incorrect API key fixture-key" } }, { status: 401 });
    },
  });
  const selected = launch(`${upstream.url}v1`);
  const env = spawnEnv(
    { CODEX_HOME: "/personal", OPENAI_API_KEY: "machine", CODEX_API_KEY: "other", OPENAI_BASE_URL: "https://machine.invalid/" },
    { kind: "key", key: "fixture-key" }, "/session",
    [["OPENAI_API_KEY", "bot"], ["OPENAI_BASE_URL", "https://bot.invalid"], [AUTH_ENV, "override"], [HOME_ENV, "/bot"]],
  );
  const relay = openaiRelay(selected, env);
  try {
    expect(env).toEqual({ CODEX_HOME: "/session", OPENAI_API_KEY: "bot", OPENAI_BASE_URL: "https://bot.invalid" });
    expect(JSON.stringify(selected)).not.toContain("fixture-key");
    expect((await fetch(`${relay.url}/responses`, turn("other"))).status).toBe(400);
    expect((await fetch(`${relay.url}/models`, turn())).status).toBe(404);
    expect((await fetch(`${relay.url}/responses`, turn())).status).toBe(502);
    const refusal = await fetch(`${relay.url}/responses`, turn());
    expect(refusal.status).toBe(401);
    expect(await refusal.text()).not.toContain("fixture-key");
    expect(received).toEqual(Array(2).fill("/v1/responses Bearer fixture-key ultrafast"));
  } finally {
    relay.stop();
    upstream.stop(true);
  }
  expect(() => openaiRelay(launch("http://outside.example"), { [AUTH_ENV]: "dummy" })).toThrow(/https/);
  expect(() => openaiRelay(selected, {})).toThrow(/key/);
});

test("an open subscription relay follows a renewal and stops at sign-out, never substituting a key", async () => {
  const sent: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = JSON.parse(await req.text());
      sent.push([req.headers.get("chatgpt-account-id"), req.headers.get("authorization"), body.store].join(":"));
      return new Response("ok");
    },
  });
  let token = "first";
  const relay = startKeyRelay(upstream.url.href, () => token ? { token, account: "devbox" } : undefined);
  try {
    expect(speedOn({ kind: "signin" }, "ultrafast")).toBe("fast");
    for (token of ["first", "renewed", ""]) {
      const answer = await fetch(`${relay.url}/responses`, turn());
      expect(answer.status).toBe(token ? 200 : 401);
    }
    expect(sent).toEqual(["devbox:Bearer first:false", "devbox:Bearer renewed:false"]);
  } finally {
    relay.stop();
    upstream.stop(true);
  }
});

for (const stream of [false, true]) {
  test(`a 401 retry masks both token generations in headers and ${stream ? "streamed" : "HTTP"} errors`, async () => {
    const old = "synthetic-token-first";
    const fresh = "synthetic-token-second";
    let attempts = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch() {
        if (++attempts === 1) return new Response(null, { status: 401 });
        const headers = { "x-request-id": old, "x-previous": fresh, "x-codex-primary-used-percent": "43" };
        const error = { code: "content_filter", message: `Rejected ${old} and ${fresh}` };
        if (!stream) return Response.json({ error }, { status: 403, headers });
        const line = `data: ${JSON.stringify({ type: "response.failed", response: { error } })}\n\n`;
        const split = line.indexOf(old) + 5;
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(Buffer.from(line.slice(0, split)));
          controller.enqueue(Buffer.from(line.slice(split)));
          controller.close();
        } }), { headers: { ...headers, "content-type": "text/event-stream" } });
      },
    });
    const relay = startKeyRelay(upstream.url.href, () => ({ token: attempts ? fresh : old, account: "devbox" }));
    try {
      const response = await fetch(`${relay.url}/responses`, turn());
      const body = await response.text();
      expect(attempts).toBe(2);
      expect(response.status).toBe(stream ? 200 : 403);
      expect(response.headers.get("x-codex-primary-used-percent")).toBe("43");
      expect(response.headers.has("x-request-id")).toBe(false);
      expect(response.headers.has("x-previous")).toBe(false);
      expect(body).not.toContain(old);
      expect(body).not.toContain(fresh);
      expect(body).toContain("content_filter: Rejected");
    } finally {
      relay.stop();
      upstream.stop(true);
    }
  });
}

test("hosted subscription uses its own relay capability, no on-box credentials or provider substitution", async () => {
  const received: string[] = [];
  const box = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = JSON.parse(await request.text());
      received.push(`${new URL(request.url).pathname} ${request.headers.get("authorization")} ${body.store}`);
      return new Response('data: {"error":"fixture-capability"}\n\n', { headers: { "content-type": "text/event-stream" } });
    },
  });
  const selected = { ...launch(`${box.url}session`), apiKey: false, serviceTier: "priority" };
  const env: Record<string, string | undefined> = { [AUTH_ENV]: "fixture-capability" };
  const relay = openaiRelay(selected, env);
  try {
    expect(env).toEqual({});
    expect(JSON.stringify(selected)).not.toContain("fixture-capability");
    const reply = await fetch(`${relay.url}/responses`, turn());
    expect(await reply.text()).not.toContain("fixture-capability");
    expect(received).toEqual(["/session/responses Bearer fixture-capability false"]);
    expect(() => openaiRelay(selected, {})).toThrow(/sign-in/);
  } finally {
    relay.stop();
    box.stop(true);
  }
});

test("a hosted POST waits through a handoff longer than Bun's idle timeout", async () => {
  let posts = 0;
  const box = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch() {
    posts++;
    await Bun.sleep(10_000);
    return new Response("continued");
  } });
  const selected = { ...launch(`${box.url}v2`), hostedRelay: true };
  const script = `
    import { startKeyRelay } from ${JSON.stringify(import.meta.resolve("../../src/node/runner/host/openai_relay.ts"))};
    const relay = startKeyRelay(${JSON.stringify(selected.endpoint)}, "fixture", undefined, ${JSON.stringify(selected)});
    try {
      const response = await fetch(relay.url + "/responses", { ...${JSON.stringify(turn())}, timeout: false, signal: AbortSignal.timeout(15_000) });
      console.log(await response.text());
    } finally { relay.stop(); }
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" }, stdout: "pipe" });
    expect(await child.exited).toBe(0);
    expect((await child.stdout.text()).trim()).toBe("continued");
    expect(posts).toBe(1);
  } finally {
    box.stop(true);
  }
}, 20_000);

test("only a hosted relay retries a lost guest link once, never an HTTP answer or a started stream", async () => {
  const requests: string[] = [];
  let mode = "move";
  let streaming: Socket | undefined;
  const box = createServer((socket) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\r\n\r\n");
      if (end < 0 || text.length < end + 4 + Number(/content-length: (\d+)/i.exec(text)?.[1])) return;
      requests.push(text);
      if (mode === "move" && requests.length === 2) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
      else if (mode === "answered") socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      else if (mode === "stream") {
        streaming = socket;
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 100\r\n\r\ndata: first\n\n");
      } else socket.destroy();
    });
  });
  await new Promise<void>((ready) => box.listen(0, "127.0.0.1", ready));
  const selected = launch(`http://127.0.0.1:${(box.address() as { port: number }).port}/v1`);
  const hosted = openaiRelay({ ...selected, hostedRelay: true }, { [AUTH_ENV]: "fixture-capability" });
  const linked = openaiRelay(selected, { [AUTH_ENV]: "fixture-key" });
  const call = (relay = hosted) => fetch(`${relay.url}/responses`, { ...turn(), headers: { "x-client-request-id": "same-turn" } });
  const relayId = (index: number) => /x-fleetd-relay-id: ([\da-f-]+)/i.exec(requests[index]!)?.[1];
  try {
    expect(await (await call()).text()).toBe("ok");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatch(/x-client-request-id: same-turn/i);
    expect(relayId(0)).toHaveLength(36);
    expect(requests[1]).toBe(requests[0]!);
    mode = "down";
    expect((await call()).status).toBe(502);
    expect(requests).toHaveLength(4);
    expect(relayId(2)).toHaveLength(36);
    expect(relayId(2)).not.toBe(relayId(0));
    expect(relayId(3)).toBe(relayId(2));
    expect((await call(linked)).status).toBe(502);
    expect(requests).toHaveLength(5);
    expect(requests[4]).not.toMatch(/x-fleetd-relay-id/i);
    mode = "answered";
    expect((await call()).status).toBe(502);
    expect(requests).toHaveLength(6);
    mode = "stream";
    const body = (await call()).body!.getReader();
    expect(new TextDecoder().decode((await body.read()).value)).toContain("data: first");
    streaming!.destroy();
    await body.read().catch(() => {});
    expect(requests).toHaveLength(7);
  } finally {
    streaming?.destroy();
    hosted.stop();
    linked.stop();
    box.close();
  }
});

test("an exact review never reaches the provider on a different model or effort", async () => {
  const received: string[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      received.push(await request.text());
      return new Response("ok");
    },
  });
  const relay = openaiRelay({ ...launch(provider.url.href), exactReview: true }, { [AUTH_ENV]: "fixture-key" });
  const ask = (model: string, effort?: string) => fetch(`${relay.url}/responses`, { method: "POST", body: JSON.stringify({ model, reasoning: { effort } }) });
  try {
    expect((await ask("other", "high")).status).toBe(400);
    expect((await ask(model)).status).toBe(400);
    expect((await ask(model, "low")).status).toBe(400);
    expect(received).toHaveLength(0);
    expect((await ask(model, "high")).status).toBe(200);
    expect(received).toHaveLength(1);
  } finally {
    relay.stop();
    provider.stop(true);
  }
});

test("a broken picture or sound in the history becomes the same words on every request, and a good one stays byte for byte", async () => {
  // Both hold the short value by chance.
  const good = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const received: any[] = [];
  // Refuses the whole request for one bad picture, as OpenAI does.
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json() as any;
      const urls: string[] = body.input.flatMap((item: any) => item.output ?? item.content).map((part: any) => part.image_url ?? part.audio_url).filter(Boolean);
      if (!urls.every((url) => /^data:(?:image\/(?:png|jpeg|gif|webp)|audio\/wav);base64,(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(url))) {
        return Response.json({ error: { type: "invalid_request_error", message: "input_image image_url must be valid base64" } }, { status: 400 });
      }
      received.push(body.input);
      return new Response("ok");
    },
  });
  const secret = Buffer.concat([Buffer.from(good.split(",")[1]!, "base64"), Buffer.from("saved-secret-value")]).toString("base64");
  const picture = (image_url: string) => ({ type: "input_image", image_url, detail: "high" });
  const sound = (audio_url: string) => ({ type: "input_audio", audio_url });
  const wav = `data:audio/wav;base64,UklGRgAAAABXQVZFR42m${"A".repeat(40)}`;
  const relay = startKeyRelay(provider.url.href, "fixture-key", new Masker([["PIN", "R42m"], ["KEY", "saved-secret-value"]]));
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "look" }, picture(good), picture(good.replace("AAAA", "***"))] },
    { type: "custom_tool_call_output", call_id: "c1", output: [picture(good.slice(0, -3)), picture("data:image/png;base64,"), picture("data:image/svg+xml;base64,PHN2Zy8+"), picture(`data:image/png;base64,${secret}`)] },
    { type: "custom_tool_call_output", call_id: "c2", output: [sound(wav), sound(`${wav}*`)] },
  ];
  try {
    for (const more of [[], [{ type: "message", role: "user", content: [{ type: "input_text", text: "go on" }] }]]) {
      const answer = await fetch(`${relay.url}/responses`, { method: "POST", body: JSON.stringify({ model, input: [...input, ...more] }) });
      expect(answer.status).toBe(200);
    }
  } finally {
    relay.stop();
    provider.stop(true);
  }
  const words = (why: string) => ({ type: "input_text", text: `[A picture was left out here because ${why}. You have not seen it.]` });
  const broken = words("its data is broken or held a saved secret");
  expect(received[0][0].content).toEqual([{ type: "input_text", text: "look" }, picture(good), broken]);
  expect(received[0][1].output).toEqual([broken, words("it is empty"), words("it is not a PNG, JPEG, GIF or WebP"), broken]);
  expect(received[0][2].output).toEqual([sound(wav), { type: "input_text", text: "[A sound was left out here because its data is broken or held a saved secret. You have not heard it.]" }]);
  expect(received[1].slice(0, 3)).toEqual(received[0]);
});

test("a good picture the provider refuses is left out from then on, and the others stay", async () => {
  const png = (fill: number, size: number) => `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(size, fill)]).toString("base64")}`;
  const picture = (image_url: string) => ({ type: "input_image", image_url });
  const [small, big, last] = [picture(png(1, 100)), picture(png(2, 5000)), picture(png(3, 100))];
  let unnamed = "";
  const received: any[] = [];
  const ids: (string | null)[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { input } = await request.json() as any;
      received.push(input);
      ids.push(request.headers.get("x-fleetd-relay-id"));
      for (const [i, item] of input.entries()) for (const [j, part] of (item.content ?? item.output).entries()) {
        if (!(part.image_url?.length > 4000)) continue;
        const error = !unnamed ? { code: "image_too_large", param: `input[${i}].${item.content ? "content" : "output"}[${j}].image_url`, message: "Over 1 MiB" }
          : { message: unnamed };
        return Response.json({ error: { type: "invalid_request_error", ...error } }, { status: 400 });
      }
      return input.length > 3 ? Response.json({ error: { message: "Unknown parameter" } }, { status: 400 }) : new Response("ok");
    },
  });
  const words = { type: "input_text", text: "[A picture was left out here because the model's provider refused it. You have not seen it.]" };
  const start = () => startKeyRelay(provider.url.href, "fixture-key", undefined, { ...launch("http://127.0.0.1"), hostedRelay: true });
  let relay = start();
  const ask = async (input: unknown[]) => (await fetch(`${relay.url}/responses`, { method: "POST", body: JSON.stringify({ model, input }) })).status;
  const user = { type: "message", role: "user", content: [small] };
  const history = [user, { type: "custom_tool_call_output", call_id: "c1", output: [big, last] }];
  try {
    expect(await ask(history)).toBe(200);
    expect(received).toEqual([history, [user, { ...history[1], output: [words, last] }]]);
    expect(ids[0] && ids[1] && ids[0] !== ids[1]).toBe(true);
    // The next request leaves it out at once, in the same words, and a refusal about something else goes back as it is.
    expect(await ask([...history, user])).toBe(200);
    expect(received[2]).toEqual([...received[1], user]);
    expect(received).toHaveLength(3);
    expect(await ask([...history, user, user])).toBe(400);
    expect(received).toHaveLength(4);
    // A refusal that doesn't say which: the largest goes for a size, else the newest first, and the next request starts
    // with every picture again.
    const say = (...content: unknown[]) => [{ type: "message", role: "user", content }];
    for (const [refusal, first] of [["The image is too large", [small, words, last]], ["The image is not valid", [small, words, words]]] as const) {
      relay.stop();
      relay = start();
      unnamed = refusal;
      expect(await ask(say(small, big, last))).toBe(200);
      expect(received.at(-1)).toEqual(say(...first));
      expect(await ask(say(small, last))).toBe(200);
      expect(received.at(-1)).toEqual(say(small, last));
    }
    // A picture it never names doesn't cost the ones that come after it: each request starts with all, then leaves out
    // the one that was the problem before.
    relay.stop();
    relay = start();
    for (const after of [[], [small], [small, last], [small, last, last]]) {
      const before = received.length;
      expect(await ask(say(big, ...after))).toBe(200);
      expect(received.slice(before)).toEqual([say(big, ...after), say(words, ...after)]);
    }
    // Met first behind many newer ones, it takes a bounded number of tries, and fewer on each later request.
    relay.stop();
    relay = start();
    const many = say(big, ...Array.from({ length: 200 }, (_, i) => picture(png(4, 200 + i))));
    const tries = [];
    for (let i = 0; i < 5; i++) {
      const before = received.length;
      expect(await ask(many)).toBe(200);
      tries.push(received.length - before);
    }
    expect(tries[0]).toBe(16); // The first, 8 with one picture less each, then 2 to 128 less.
    expect(tries.at(-1)).toBe(2);
    expect(received.at(-1)).toEqual([{ ...many[0], content: [words, ...many[0]!.content.slice(1)] }]);
  } finally {
    relay.stop();
    provider.stop(true);
  }
});

test("a picture left out because a request held too many is back in the next one", async () => {
  const counts: number[] = [];
  const small = { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  const larger = { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP8z8Dwn4GBgYGJAQoAHxcCAk+Uzr4AAAAASUVORK5CYII=" };
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const pictures = (await request.json() as any).input[0].content.filter((part: any) => part.type === "input_image");
      counts.push(pictures.length);
      return pictures.length > 1500 ? Response.json({ error: { message: "Too many images. Limit is 1500 images per request." } }, { status: 400 }) : new Response("ok");
    },
  });
  const relay = startKeyRelay(provider.url.href, "fixture-key");
  try {
    for (const count of [1, 1501, 1]) {
      const content = [...Array(count - 1).fill(small), larger];
      const answer = await fetch(`${relay.url}/responses`, { method: "POST", body: JSON.stringify({ model, input: [{ type: "message", role: "user", content }] }) });
      expect(answer.status).toBe(200);
    }
    expect(counts).toEqual([1, 1501, 1500, 1]);
  } finally {
    relay.stop();
    provider.stop(true);
  }
});

/** A provider that notes which pictures of each request it gets ("x-x": the second one is words) and how many bytes. */
function pictureProvider(refuse: (parts: any[], bytes: number) => Response | undefined) {
  const received: string[] = [];
  let text = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 512 * 1024 * 1024,
    async fetch(request) {
      text = await request.text();
      const parts: any[] = (JSON.parse(text) as any).input[0].content;
      received.push(parts.map((part) => (part.image_url ? "x" : "-")).join(""));
      return refuse(parts, Buffer.byteLength(text)) ?? new Response("ok");
    },
  });
  return {
    async ask(relay: { url: string }, content: unknown[]) {
      received.length = 0;
      const body = JSON.stringify({ model, input: [{ type: "message", role: "user", content }] });
      const answer = await fetch(`${relay.url}/responses`, { method: "POST", body });
      return { status: answer.status, received: [...received], same: text === body };
    },
    relay: (hosted = false) => startKeyRelay(server.url.href, "fixture-key", undefined, hosted ? { ...launch("http://127.0.0.1"), hostedRelay: true } : undefined),
    stop: () => server.stop(true),
  };
}
const pictureOf = (size: number, fill = size % 251) => ({ type: "input_image", image_url: `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(size, fill)]).toString("base64")}` });

test("a request over the 64 MiB of the service's relay goes out without its oldest pictures, the same ones each time", async () => {
  const mb = 750_000; // 1 MB once written as base64.
  const limit = 64 * 1024 * 1024;
  const provider = pictureProvider((_, bytes) => (bytes > limit ? new Response(null, { status: 413 }) : undefined));
  const relay = provider.relay(true);
  const history = (count: number) => Array.from({ length: count }, (_, i) => pictureOf(8 * mb + 3 * i));
  try {
    expect((await provider.ask(relay, history(8))).received).toEqual(["xxxxxxxx"]);
    // Cut to well below the limit: the next ones need no other cut, and the start of the history stays the same.
    expect((await provider.ask(relay, history(9))).received).toEqual(["---xxxxxx"]);
    expect((await provider.ask(relay, history(10))).received).toEqual(["---xxxxxxx"]);
    expect((await provider.ask(relay, history(11))).received).toEqual(["-----xxxxxx"]);
    // Of one picture that is there several times, only as many copies go as it takes.
    expect((await provider.ask(relay, Array(5).fill(pictureOf(16 * mb)))).received).toEqual(["--xxx"]);
    // The newest one stays if it fits, and past Bun's own 128 MiB a request gets through too.
    expect((await provider.ask(relay, [pictureOf(8 * mb), pictureOf(60 * mb)])).received).toEqual(["-x"]);
    expect((await provider.ask(relay, [...history(18), { type: "input_text", text: "go on" }])).received.at(-1)).toEndWith("xxxxxx-");
    expect((await provider.ask(relay, [pictureOf(70 * mb)])).received).toEqual(["-"]);
  } finally {
    relay.stop();
    provider.stop();
  }
}, 20_000);

test("a refusal for a size or a count sets no limit for later requests, and keeps every copy it can", async () => {
  let refuse: Parameters<typeof pictureProvider>[0] = () => undefined;
  const provider = pictureProvider((parts, bytes) => refuse(parts, bytes));
  const large = (part: any) => part.image_url?.length > 13_000;
  try {
    // A 413 may say nothing of pictures: the largest goes, for this request only.
    for (const [status, message] of [[413, ""], [413, "The image is too large"], [400, "Image has too many pixels"]] as const) {
      refuse = (parts) => (parts.some(large) ? Response.json({ error: { message } }, { status }) : undefined);
      const relay = provider.relay();
      for (const more of [[], [9000, 9003], [9000, 9003, 9006], [9000, 9003, 9006, 9009]]) {
        const all = "x".repeat(more.length);
        const { status, received } = await provider.ask(relay, [10_000, ...more].map((size) => pictureOf(size)));
        expect(status).toBe(200);
        expect(received.at(-1)).toBe(`-${all}`);
      }
      relay.stop();
    }
    // Of a picture that is there twice, one stays when there is room for one.
    for (const [status, message] of [[413, ""], [413, "Total size of all images exceeds request size limit"], [400, "Too many image inputs. Limit is 1 per request."]] as const) {
      refuse = (parts) => (parts.filter((part) => part.image_url).length > 1 ? Response.json({ error: { message } }, { status }) : undefined);
      const relay = provider.relay();
      for (let turn = 0; turn < 2; turn++) expect((await provider.ask(relay, [pictureOf(100), pictureOf(100)])).received.map((parts) => parts.replaceAll("-", ""))).toEqual(["xx", "x"]);
      expect((await provider.ask(relay, [pictureOf(100)])).received).toEqual(["x"]);
      relay.stop();
    }
    // After a refusal that names one, the guesses go one by one again.
    refuse = (parts) => {
      const count = parts.filter((part) => part.image_url).length;
      if (count > 3) return new Response(null, { status: 413 });
      if (large(parts[0])) return Response.json({ error: { message: "Invalid image", param: "input[0].content[0].image_url" } }, { status: 400 });
      return count > 1 ? Response.json({ error: { message: "Too many images. Limit is 1." } }, { status: 400 }) : undefined;
    };
    const named = provider.relay();
    const { received } = await provider.ask(named, [pictureOf(10_000), ...Array(10).fill(pictureOf(10_003))]);
    expect(received.slice(-3).map((parts) => parts.replaceAll("-", ""))).toEqual(["xxx", "xx", "x"]);
    named.stop();
    // One that is accepted goes out byte for byte.
    refuse = () => undefined;
    const relay = provider.relay();
    expect(await provider.ask(relay, [{ type: "input_text", text: "look" }, pictureOf(100), pictureOf(100), pictureOf(5000)])).toEqual({ status: 200, received: ["-xxx"], same: true });
    // With nothing left to leave out, the refusal goes back.
    refuse = () => new Response(null, { status: 413 });
    expect(await provider.ask(relay, [pictureOf(100), pictureOf(103)])).toMatchObject({ status: 413, received: ["xx", "x-", "--"] });
    expect(await provider.ask(relay, [])).toMatchObject({ status: 413, received: [""] });
    relay.stop();
  } finally {
    provider.stop();
  }
});
