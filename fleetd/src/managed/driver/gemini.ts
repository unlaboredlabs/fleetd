// agy 1.6.4 repeats a dropped request itself, but accepts EOF as success even
// halfway through an answer. End either case with a terminal Gemini error so
// the service hears the network failure and decides when to try again.
const dropped = { error: { code: 400, message: "A network issue interrupted the Gemini response.", status: "INVALID_ARGUMENT" } };

/** The calls that ask a model on a Google sign-in. */
export const GOOGLE_MODEL = /:(streamGenerateContent|generateContent)$/;

/** `google`: on a person's Google sign-in, whose events hold the answer under `response`. */
export async function geminiAnswer(call: Promise<Response>, stream: boolean, signal: AbortSignal, google = false): Promise<Response> {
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
      // An HTTP 401 has agy drop the stand-in and renew it at Google's own address, and no later call goes out.
      // Told in the answer instead, it ends the turn with the reason and keeps the stand-in.
      if (google && response.status === 401) {
        let message;
        try { message = JSON.parse(text).error.message; } catch {}
        const error = { code: 401, message: message || "Google refused the sign-in.", status: "UNAUTHENTICATED" };
        return stream ? new Response(JSON.stringify({ error }) + "\n\n", { headers: { "content-type": "text/event-stream" } }) : Response.json({ error }, { status: 400 });
      }
      return new Response(text, response);
    }
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(events(response.body, signal, google), { headers });
  } catch {
    return signal.aborted ? new Response(null, { status: 499 }) : Response.json(dropped, { status: 400 });
  }
}

async function* events(body: ReadableStream<Uint8Array> | null, signal: AbortSignal, google: boolean) {
  const decoder = new TextDecoder();
  let finished = false;
  let rest = "";
  try {
    if (body) for await (const chunk of body) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5));
        if (google && event.error) {
          yield JSON.stringify({ error: event.error }) + "\n\n";
          return;
        }
        const data = google ? event.response ?? event : event;
        if (data.error || data.promptFeedback?.blockReason || data.candidates?.some((c: { finishReason?: string }) => c.finishReason)) finished = true;
        // agy reads one JSON value per data line and treats an extra blank
        // line before an error as a reason to repeat the request.
        yield line.trimEnd() + "\n\n";
      }
    }
  } catch {
    // Drop a partial line. Nothing after a finish marker can undo that answer.
  }
  // There agy passes over an error in a data line, and takes it as its own line.
  if (!finished && !signal.aborted) yield (google ? "" : "data: ") + JSON.stringify(dropped) + "\n\n";
}
