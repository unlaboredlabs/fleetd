// agy 1.6.4 repeats a dropped request itself, but accepts EOF as success even
// halfway through an answer. End either case with a terminal Gemini error so
// the service hears the network failure and decides when to try again.
const dropped = { error: { code: 400, message: "A network issue interrupted the Gemini response.", status: "INVALID_ARGUMENT" } };

export async function geminiAnswer(call: Promise<Response>, stream: boolean, signal: AbortSignal): Promise<Response> {
  try {
    const response = await call;
    if (!response.ok || !stream) {
      // agy retries real refusals a bounded number of times, then reports their
      // message over ACP. A Retry-After header alone wouldn't reach the driver.
      const text = await response.text();
      const after = response.headers.get("retry-after");
      if (response.status === 429 && after) {
        const seconds = /^\d+$/.test(after) ? Number(after) : Math.ceil((Date.parse(after) - Date.now()) / 1000);
        let data;
        try { data = JSON.parse(text); } catch { return new Response(text, response); }
        if (seconds > 0 && typeof data?.error?.message === "string") {
          data.error.message += ` (retry after ${seconds}s)`;
          return Response.json(data, { status: response.status, headers: { "retry-after": after } });
        }
      }
      return new Response(text, response);
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(events(response.body, signal), { headers });
  } catch {
    return signal.aborted ? new Response(null, { status: 499 }) : Response.json(dropped, { status: 400 });
  }
}

async function* events(body: ReadableStream<Uint8Array> | null, signal: AbortSignal) {
  const decoder = new TextDecoder();
  let finished = false;
  let rest = "";
  try {
    if (body) for await (const chunk of body) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = JSON.parse(line.slice(5));
        if (data.error || data.promptFeedback?.blockReason || data.candidates?.some((c: { finishReason?: string }) => c.finishReason)) finished = true;
        // agy reads one JSON value per data line and treats an extra blank
        // line before an error as a reason to repeat the request.
        yield line.trimEnd() + "\n\n";
      }
    }
  } catch {
    // Drop a partial line. Nothing after a finish marker can undo that answer.
  }
  if (!finished && !signal.aborted) yield "data: " + JSON.stringify(dropped) + "\n\n";
}
