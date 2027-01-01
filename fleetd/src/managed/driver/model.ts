import { grokModelCatalog } from "../../node/runner/host/grok_relay.ts";
import { MANAGED_STEP, type RunUsage } from "../../shared/sessions.ts";
import { GOOGLE_MODEL, geminiAnswer } from "./gemini.ts";
import type { SignIn } from "./program.ts";

/** A question may leave as `send` says: a string replaces its body. Its answer is passed on only once `saved` says so. */
export interface Question {
  send: Promise<boolean | string>;
  saved: Promise<"saved" | "conflict" | "stopped">;
  /** Hears of an answer that is thrown away: in the end what it took, and how to end it before. */
  unused?(usage: Promise<RunUsage | undefined>, stop: () => void): void;
}

const first = (...counts: unknown[]) => counts.find(n => typeof n === "number") as number | undefined ?? 0;

/** The tokens an answer says it took, in each provider's words. One that breaks off has said some of them. */
async function tokens(body: ReadableStream<Uint8Array>): Promise<RunUsage | undefined> {
  const decoder = new TextDecoder();
  let usage: RunUsage | undefined;
  let rest = "";
  try {
    for await (const chunk of body) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        if (!/"usage(Metadata)?"/.test(line)) continue;
        const event = JSON.parse(line.replace(/^data:/, ""));
        const said = event.message?.usage ?? event.response?.usage ?? event.usage ?? {};
        const google = (event.response ?? event).usageMetadata;
        usage = {
          inputTokens: first(said.input_tokens, google && first(google.promptTokenCount) - first(google.cachedContentTokenCount), usage?.inputTokens),
          outputTokens: first(said.output_tokens, google && first(google.candidatesTokenCount) + first(google.thoughtsTokenCount), usage?.outputTokens),
          cacheReadInputTokens: first(said.cache_read_input_tokens, said.input_tokens_details?.cached_tokens, google?.cachedContentTokenCount, usage?.cacheReadInputTokens),
          cacheCreationInputTokens: first(said.cache_creation_input_tokens, said.input_tokens_details?.cache_write_tokens, usage?.cacheCreationInputTokens),
        };
      }
    }
  } catch {}
  return usage;
}

/** Takes in an answer while it is held, so that it is all there once it may be passed on. */
function hold(answer: Response) {
  if (!answer.body) return { answer };
  const [passed, read] = answer.body.tee();
  const headers = new Headers(answer.headers);
  headers.delete("content-length");
  return { answer: new Response(passed, { status: answer.status, statusText: answer.statusText, headers }), usage: tokens(read) };
}

/** Our own failure in the form the providers give theirs, which every program reads its message from. */
const notForwarded = (code: number, status: string) => Response.json({ error: { code, message: MANAGED_STEP, status } }, { status: code });

// Each question leaves at once, and its answer waits here until everything the question rests on is saved. Several can
// share the same connection. Only the fixed upstream socket can carry a request out of the VM, and the service supplies
// credentials there.
export function modelDoor(path: string | undefined, upstream: string, signIn: SignIn | undefined, ask: (request: Request) => Question, relay?: { url: string; token: string }, unready?: (why: { code: number; message: string }) => void) {
  const forward = async (request: Request, signIn: SignIn, body: true | string, signal: AbortSignal): Promise<Response> => {
    const { pathname, search } = new URL(request.url);
    const headers = new Headers(request.headers);
    if (typeof body === "string") {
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
    const grokModels = signIn.grok === true && pathname === "/v1/models";
    if (grokModels) headers.delete("accept-encoding");
    const call = fetch((relay?.url ?? "http://localhost") + pathname + search, {
      unix: relay ? undefined : upstream, method: request.method, headers, body: typeof body === "string" ? body : request.body, redirect: "manual",
      signal, timeout: false, decompress: grokModels,
    });
    // Managed Grok Build connects here directly, bypassing the node's relay.
    if (grokModels) {
      const response = await call;
      if (!response.ok) return response;
      return new Response(grokModelCatalog(await response.text()), { headers: { "content-type": "application/json" } });
    }
    // Grok and agy ask again after a 5xx. This question already counts as asked, so a 400 ends the turn instead.
    const ended = (error: unknown) => {
      if (signal.aborted) throw error;
      return notForwarded(400, "INVALID_ARGUMENT");
    };
    if (signIn.grok && pathname.endsWith("/responses")) {
      const response = await call.catch(ended);
      if (response.ok) return response;
      // A 400 ends Grok's own retry loop. Keep the provider's refusal for ACP.
      const text = await response.text();
      let message = text;
      try { message = JSON.parse(text).error.message; } catch {}
      return Response.json({ error: { message: message || "Grok refused the request." } }, { status: 400 });
    }
    if (!signIn.google && signIn.header !== "x-goog-api-key") return call;
    const answer = await geminiAnswer(call.catch(ended), pathname.endsWith(":streamGenerateContent"), signal, signIn.google);
    if (signIn.google && !answer.ok && answer.status !== 404 && !GOOGLE_MODEL.test(pathname)) {
      try {
        const { error } = JSON.parse(await answer.clone().text()) as { error: { code: number; message: string } };
        if (error.message) unready?.(error);
      } catch {}
    }
    return answer;
  };
  return Bun.serve({
    ...(path ? { unix: path } : { hostname: "127.0.0.1", port: 0 }),
    async fetch(request, server) {
      if (!signIn || request.headers.get(signIn.header) !== signIn.value) {
        return new Response(null, { status: 403 });
      }
      server.timeout(request, 0);
      // Only a new message can resolve an edit conflict. Retrying this same call delays the warning.
      const denied = () => signIn.grok
        ? Response.json({ error: { message: "A network issue interrupted the Grok response." } }, { status: 400 })
        : new Response(null, { status: 409, headers: { "x-should-retry": "false" } });
      const { send: sending, saved, unused } = ask(request);
      const send = await sending;
      if (send === false || request.signal.aborted) return denied();
      const call = new AbortController();
      const stop = () => call.abort();
      request.signal.addEventListener("abort", stop);
      const held = forward(request, signIn, send, call.signal).then(hold);
      // One that fails is told in its turn.
      held.catch(() => {});
      let how: "saved" | "conflict" | "stopped" | undefined;
      try {
        how = await saved;
        if (request.signal.aborted) how = "stopped";
      } finally {
        // One thrown away is read to its end, where it says what it took, unless the agent is stopped.
        if (how === "stopped") stop();
        else if (how !== "saved") request.signal.removeEventListener("abort", stop);
        if (how !== "saved") unused?.(held.then(({ usage }) => usage, () => undefined), stop);
      }
      return how === "saved" ? (await held).answer : denied();
    },
    error: () => notForwarded(502, "UNAVAILABLE"),
  });
}
