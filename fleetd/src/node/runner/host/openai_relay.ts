// Codex and its tools never receive the workspace key or the ChatGPT credential. Only the session host reads
// them. One unguessable, loopback-only Responses endpoint per launch, supplied over the app-server pipe (not
// argv or a Codex config file). No redirect following or general-purpose authenticated proxy.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestMasker } from "../../mask_output.ts";
import { pictures, refusedPictures, withoutBrokenMedia } from "../codex_media.ts";
import { tagUserAgent } from "../usage_tags.ts";
import { chatgptTokens, AUTH_ENV, CODEX_RESPONSES_URL, type CodexSpec, DEFAULT_ENDPOINT, endpointProblem, KEY_MISSING_TEXT, SIGNIN_FILE, SIGNIN_MISSING_TEXT, SIGNIN_TEXT } from "../codex_spec.ts";

type Credentials = { token: string; account?: string };
type Relay = { url: string; stop: () => void };

// A fresh read per request follows renewal, replacement and sign-out without ever copying a refresh token
// into a session or rotating it here. Only the workspace's designated holder renews the sign-in.
function subscription(dir: string, previous?: string): Credentials | undefined {
  try {
    const text = readFileSync(join(dir, SIGNIN_FILE), "utf8");
    const { accessToken, chatgptAccountId } = chatgptTokens(text, previous);
    return { token: accessToken, account: chatgptAccountId };
  } catch {}
  return undefined;
}

// Codex translates some error codes (notably content_policy_violation) to "other" and only
// forwards the message. Keep the provider's reason distinguishable from ordinary invalid input.
function withCode(text: string, status?: number): string {
  try {
    const body = JSON.parse(text);
    const error = body?.response?.error ?? body?.error ?? body?.detail ?? body;
    if (typeof error?.message !== "string") return text;
    const code = typeof error.code === "string" && error.code ? `${error.code}: ` : "";
    error.message = `${status ? `HTTP ${status}: ` : ""}${code}${error.message}`;
    return JSON.stringify(body);
  } catch {
    return text;
  }
}

// A provider can echo a rejected credential in either an HTTP error or a response.failed SSE frame.
// Buffer only the unfinished line: a token split between network packets must still be removed.
export function sanitized(body: ReadableStream<Uint8Array> | null, redact: (text: string) => string) {
  if (!body) return null;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const clean = (text: string) => encoder.encode(redact(text).replace(/^data: *(.+)$/gm, (line, data: string) =>
    /"type"\s*:\s*"(?:response\.failed|error)"/.test(data) ? `data: ${withCode(data)}` : line,
  ));
  let pending = "";
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const end = pending.lastIndexOf("\n") + 1;
      if (!end) return;
      controller.enqueue(clean(pending.slice(0, end)));
      pending = pending.slice(end);
    },
    flush(controller) {
      if (pending) controller.enqueue(clean(pending + decoder.decode()));
    },
  }));
}

/** The largest request the service's own relay takes (fleetd-cloud's src/hosted/codex_relay.ts). */
const HOSTED_LIMIT = 64 * 1024 * 1024;
const CUT = HOSTED_LIMIT / 4;

/** The oldest pictures to leave out of a request of `size` bytes so that it fits. Always a multiple of CUT, so later
 * requests leave out the same ones until the next, and the cached part of the prompt stays the same. The newest one
 * goes only if it must. */
function overHostedLimit(input: unknown, size: number): unknown[] {
  const over = size - HOSTED_LIMIT;
  const out: unknown[] = [];
  if (over <= 0) return out;
  const all = pictures(input);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  for (let freed = 0; out.length < all.length && (freed < over || (freed < Math.ceil(over / CUT) * CUT && out.length < all.length - 1)); ) {
    const picture = all[out.length]!;
    out.push(picture);
    freed += bytes(picture) - bytes(withoutBrokenMedia(picture, new Set([picture])));
  }
  return out;
}

export function startKeyRelay(target: string, auth: string | (() => Credentials | undefined), masker?: RequestMasker, spec?: CodexSpec, tags?: string): Relay {
  const base = target.replace(/\/+$/, "");
  const prefix = `/${randomBytes(24).toString("hex")}`;
  /** Hashes of the pictures a refusal pointed at: every later request carries them too, and leaves them out from the start. */
  const refused = new Set<number | bigint>();
  /** Those without which it took a request after a refusal that pointed at none, the latest last: only the first to try
   * after another such refusal, as each request starts with them. */
  let suspects: (number | bigint)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    // A session's pictures can pass Bun's own 128 MiB: one is made smaller below.
    maxRequestBodySize: 512 * 1024 * 1024,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== "POST" || path !== `${prefix}/responses`) return new Response("not found", { status: 404 });
      const credentials = typeof auth === "string" ? { token: auth } : auth();
      if (!credentials) return Response.json({ error: { message: spec?.apiKey ? KEY_MISSING_TEXT : SIGNIN_TEXT } }, { status: 401 });
      // A retry can echo either bearer. Keep the two values only for this request, longest first
      // so redacting a prefix never leaves the rest of the replacement visible.
      const tokens = [credentials.token];
      const headers = new Headers(request.headers);
      tagUserAgent(headers, tags);
      for (const name of ["host", "accept-encoding", "content-length", "chatgpt-account-id"]) headers.delete(name);
      if (spec?.hostedRelay) headers.set("x-fleetd-relay-id", crypto.randomUUID());
      headers.set("authorization", `Bearer ${credentials.token}`);
      if (credentials.account) headers.set("chatgpt-account-id", credentials.account);
      let body: Record<string, unknown>;
      try {
        if (headers.has("content-encoding")) throw new Error();
        body = await request.json() as Record<string, unknown>;
        if (!body || typeof body !== "object" || Array.isArray(body) || (spec && body.model !== spec.model)) throw new Error();
      } catch {
        return Response.json({ error: { message: "Unexpected Codex model or request format" } }, { status: 400 });
      }
      // A reviewer must never run with a substituted effort, even if the client silently clamped it.
      if (spec?.exactReview && (body.reasoning as { effort?: unknown } | undefined)?.effort !== spec.effort) {
        return Response.json({ error: { message: `Codex did not select the assigned review effort (${spec.effort}).` } }, { status: 400 });
      }
      // A custom provider doesn't inherit the account catalog's service tiers. Preserve the workspace's pick.
      if (spec?.serviceTier) body.service_tier = spec.serviceTier;
      if (credentials.account || spec?.apiKey === false) body.store = false;
      const current = typeof masker === "function" ? masker() : masker;
      const masked = current && !current.empty ? current.jsonValue(body) : body;
      let input = withoutBrokenMedia(masked.input, refused);
      let text = JSON.stringify({ ...masked, input });
      const left = new Set<unknown>(refused);
      // The service refuses a larger one before it has read it, which here is often only a lost link.
      const cut = spec?.hostedRelay ? overHostedLimit(input, Buffer.byteLength(text)) : [];
      if (cut.length) {
        for (const picture of cut) left.add(picture);
        input = withoutBrokenMedia(masked.input, left);
        text = JSON.stringify({ ...masked, input });
      }
      const post = () => fetch(`${base}/responses`, {
        method: "POST", headers, body: text, redirect: "manual", signal: request.signal,
        ...(spec?.hostedRelay ? { timeout: 35 * 60_000 } : {}),
      });
      let answer: Response;
      try {
        answer = await post().catch((error: NodeJS.ErrnoException) => {
          if (!spec?.hostedRelay || request.signal.aborted || (error.code !== "ECONNRESET" && error.code !== "EPIPE")) throw error;
          return post();
        });
        // A scheduled renewal may have landed during the call. Only retry a rejected token when a
        // different one for the same account has already arrived. Never rotate it from this process.
        if (answer.status === 401 && credentials.account && typeof auth !== "string") {
          const fresh = auth();
          if (fresh && fresh.account === credentials.account && fresh.token !== credentials.token) {
            await answer.body?.cancel();
            tokens.push(fresh.token);
            tokens.sort((a, b) => b.length - a.length);
            headers.set("authorization", `Bearer ${fresh.token}`);
            answer = await post();
          }
        }
        // A good picture can still be over a limit of the provider's own. Each round leaves out one more, and after
        // 8 guesses twice as many as the round before, so this ends soon. A guess is left out of this request only.
        let guesses = 0;
        let last: (number | bigint)[] = [];
        while ([400, 413, 422].includes(answer.status)) {
          const { likeliest, named } = refusedPictures(answer.status, await answer.clone().text(), input);
          if (!likeliest.length) break;
          const hashes = new Map(likeliest.map((picture) => [picture, Bun.hash(picture.image_url)]));
          likeliest.sort((a, b) => suspects.indexOf(hashes.get(a)!) - suspects.indexOf(hashes.get(b)!));
          guesses = named ? 0 : guesses + 1;
          const out = likeliest.slice(-(2 ** Math.max(0, guesses - 8)));
          last = [...new Set(out.map((picture) => hashes.get(picture)!))];
          // Of a guess each copy goes by itself, as a limit on the whole request may leave room for another.
          for (const picture of out) left.add(named ? hashes.get(picture)! : picture);
          if (named) refused.add(last[0]!);
          input = withoutBrokenMedia(masked.input, left);
          text = JSON.stringify({ ...masked, input });
          if (spec?.hostedRelay) headers.set("x-fleetd-relay-id", crypto.randomUUID());
          answer = await post();
        }
        if (answer.ok && last.length) suspects = [...suspects.filter((picture) => !last.includes(picture)), ...last];
      } catch {
        return Response.json({ error: { message: "fleetd's OpenAI relay got no answer" } }, { status: 502 });
      }
      if (answer.status >= 300 && answer.status < 400) return Response.json({ error: { message: "The OpenAI endpoint returned a redirect" } }, { status: 502 });
      const back = new Headers(answer.headers);
      back.delete("content-encoding");
      back.delete("content-length");
      for (const [name, value] of [...back]) if (tokens.some((token) => value.includes(token))) back.delete(name);
      const redact = (text: string) => tokens.reduce((out, token) => out.replaceAll(token, "…"), text);
      const result = answer.ok ? sanitized(answer.body, redact) : withCode(redact(await answer.text()), answer.status);
      return new Response(result, { status: answer.status, headers: back });
    },
  });
  return { url: `http://127.0.0.1:${server.port}${prefix}`, stop: () => void server.stop(true) };
}

/** Only access tokens for the account present at launch, including after a renewal. */
export function subscriptionSource(dir: string): () => Credentials | undefined {
  const account = subscription(dir)?.account;
  if (!account) throw new Error(SIGNIN_TEXT);
  return () => subscription(dir, account);
}

export function openaiRelay(spec: CodexSpec, env: Record<string, string | undefined>, masker?: RequestMasker, currentKey?: () => string | undefined, tags?: string): Relay {
  const key = env[AUTH_ENV];
  delete env[AUTH_ENV];
  if (spec.apiKey && !currentKey && !key) throw new Error(KEY_MISSING_TEXT);
  // A hosted box uses a session-bound capability for the service's relay, not the person's sign-in.
  // A local subscription can never be redirected by a custom key endpoint.
  const hosted = !spec.signinDir && !!key && !!spec.endpoint;
  if (!spec.apiKey && !spec.signinDir && !hosted) throw new Error(SIGNIN_MISSING_TEXT);
  const base = spec.apiKey || hosted ? spec.endpoint || DEFAULT_ENDPOINT : CODEX_RESPONSES_URL.slice(0, -"/responses".length);
  const problem = endpointProblem(base);
  if (problem) throw new Error(`The OpenAI endpoint ${problem}`);
  const source = spec.apiKey || hosted ? () => {
    const token = currentKey ? currentKey() : key;
    return token ? { token } : undefined;
  } : subscriptionSource(spec.signinDir!);
  const relay = startKeyRelay(base, source, masker, spec, tags);
  spec.config.model_providers = {
    fleetd: { name: "fleetd", base_url: relay.url, wire_api: "responses", request_max_retries: 0, stream_max_retries: 0 },
  };
  return relay;
}
