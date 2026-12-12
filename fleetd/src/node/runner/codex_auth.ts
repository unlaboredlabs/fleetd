// Codex credentials, shared by linked and hosted machines. The sign-in belongs to fleetd, not a
// session or the user's Codex installation. Keep the existing file/wire format and rotate it in place:
// only the workspace's elected holder uses the refresh grant. No CODEX_HOME ever needs a copy.
import { createHash, randomBytes } from "node:crypto";

export const KEY_ENV = "OPENAI_API_KEY";
export const ENDPOINT_ENV = "OPENAI_BASE_URL";
export const DEFAULT_ENDPOINT = "https://api.openai.com/v1";
export const PREFIX = "openai/";
export const SIGNIN_FILE = "chatgpt-auth.json";

export function codexModel(model: string): string | undefined {
  if (model.startsWith(PREFIX)) return model.slice(PREFIX.length) || undefined;
  return /^gpt-\S+$/.test(model) ? model : undefined;
}

type Signin = { access_token: string; refresh_token: string; id_token?: string; account_id: string; expires_at_ms?: number };
const token = (s: unknown): s is string => typeof s === "string" && !!s && !/\s/u.test(s);
function signin(text: string): Signin | undefined {
  try {
    const s = JSON.parse(text) as Signin;
    if (token(s?.access_token) && token(s.refresh_token) && token(s.account_id)) return s;
  } catch {}
  return undefined;
}

// Claims are metadata from the token endpoint, not proof of identity. OpenAI authenticates each request.
function claims(jwt: string | undefined) {
  const part = jwt?.split(".")[1];
  if (part) {
    try {
      const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      const auth = payload["https://api.openai.com/auth"];
      const plan = auth?.chatgpt_plan_type;
      return {
        account: token(auth?.chatgpt_account_id) ? auth.chatgpt_account_id as string : undefined,
        plan: typeof plan === "string" && /^[a-z]+(?:_[a-z]+)*$/i.test(plan) ? plan : undefined,
        expires: typeof payload.exp === "number" ? payload.exp * 1000 : undefined,
      };
    } catch {}
  }
  return {};
}

export const isSignin = (text: string) => signin(text) !== undefined;
export const accountOf = (text: string) => signin(text)?.account_id;
export function expiresAt(text: string): number | undefined {
  const s = signin(text);
  return Number.isFinite(s?.expires_at_ms) ? s?.expires_at_ms : claims(s?.access_token).expires;
}

export function planOf(text: string): string {
  const plan = claims(signin(text)?.access_token).plan;
  if (!plan || plan === "free") return "ChatGPT";
  return `ChatGPT ${plan.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ")}`;
}

/** The entire credential sent to app-server over its private pipe, for both account/login/start
 * and account/chatgptAuthTokens/refresh. Never hand off a refresh token or switch accounts on a 401. */
export function chatgptTokens(text: string, previousAccountId?: string | null) {
  const s = signin(text);
  if (!s || (previousAccountId != null && previousAccountId !== s.account_id)) throw new Error("This ChatGPT sign-in was removed or changed. Start a new session.");
  const access = claims(s.access_token);
  if (access.account && access.account !== s.account_id) throw new Error("The ChatGPT sign-in belongs to another account. Sign in again.");
  if ((expiresAt(text) ?? Infinity) <= Date.now()) throw new Error("The ChatGPT sign-in has expired. Wait for the workspace to renew it or sign in again.");
  return { accessToken: s.access_token, chatgptAccountId: s.account_id, chatgptPlanType: access.plan ?? "unknown" };
}

// Codex's public OAuth client (codex-rs/login). PKCE, with the same pasted localhost callback
// as before. No listening socket to share with another user's login or the computer's own CLI.
const CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const ISSUER = "https://auth.openai.com";
export const CALLBACK_PORT = 1455;
const REDIRECT = `http://127.0.0.1:${CALLBACK_PORT}/auth/callback`;

export function startChatgptLogin() {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code", client_id: CLIENT, redirect_uri: REDIRECT, scope: "openid profile email offline_access",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state,
    id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "fleetd",
  });
  return { loginUrl: `${ISSUER}/oauth/authorize?${query}`, state, verifier };
}

/** Validate only; never fetch the pasted address. */
export function callbackOf(pasted: string): string | undefined {
  let url: URL;
  try {
    url = new URL(pasted.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== String(CALLBACK_PORT)) return undefined;
  if (url.username || url.password || url.hash || url.pathname !== "/auth/callback" || url.searchParams.has("error")) return undefined;
  for (const key of ["code", "state"]) if (url.searchParams.getAll(key).length !== 1 || !url.searchParams.get(key)) return undefined;
  // OAuth requires the *exact* redirect URI used to request the code. A login started
  // before the upgrade can still be waiting on localhost rather than 127.0.0.1.
  return `${url.origin}/auth/callback${url.search}`;
}

type Request = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: "error" }) => Promise<Response>;

export async function finishChatgptLogin(attempt: { state: string; verifier: string }, pasted: string, fetcher: Request = fetch): Promise<string> {
  const callback = callbackOf(pasted);
  if (!callback) throw new Error(`Paste the whole address from your browser's bar, starting ${REDIRECT}.`);
  const { origin, searchParams: query } = new URL(callback);
  if (query.get("state") !== attempt.state) throw new Error("That address belongs to another ChatGPT sign-in. Press Sign in with ChatGPT again.");
  return exchange({ grant_type: "authorization_code", client_id: CLIENT, code: query.get("code")!, redirect_uri: `${origin}/auth/callback`, code_verifier: attempt.verifier }, fetcher);
}

/** Only called by the renewal owner, never by a session. Persist the returned JSON atomically. */
export async function refreshChatgpt(text: string, fetcher: Request = fetch): Promise<string> {
  const s = signin(text);
  if (!s) throw new Error("No ChatGPT sign-in to renew.");
  return exchange({ grant_type: "refresh_token", client_id: CLIENT, refresh_token: s.refresh_token, refresh_reason: "scheduled" }, fetcher, s);
}

/** Only these diagnostics can cross the service boundary. Never propagate the response text,
 * which may contain a code, verifier or refresh token. Transport failures are not refusals. */
export class ChatgptGrantError extends Error {
  constructor(readonly status: number, readonly invalidGrant: boolean, renewal: boolean) {
    const next = invalidGrant || status === 400 || status === 401 ? "Sign in again in Settings › AI." : "Try again shortly.";
    super(`ChatGPT refused the ${renewal ? "renewal" : "sign-in"} (HTTP ${status}). ${next}`);
  }
}

async function exchange(grant: Record<string, string>, fetcher: Request, prior?: Signin): Promise<string> {
  // Codex uses a form for authorization and JSON for renewal. No retries, redirects, provider
  // overrides or forwarded error messages: a failed request can still have spent its grant.
  let response: Response;
  try {
    response = await fetcher(`${ISSUER}/oauth/token`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(45_000),
      headers: { "content-type": prior ? "application/json" : "application/x-www-form-urlencoded" },
      body: prior ? JSON.stringify(grant) : new URLSearchParams(grant).toString(),
    });
  } catch {
    throw new Error("ChatGPT didn't answer the sign-in request. Try again shortly.");
  }
  if (!response.ok) {
    const refusal = await response.json().catch(() => undefined) as { error?: string | { code?: string } } | undefined;
    const code = typeof refusal?.error === "string" ? refusal.error : refusal?.error?.code;
    throw new ChatgptGrantError(response.status, code === "invalid_grant", !!prior);
  }
  const result = await response.json().catch(() => undefined) as (Partial<Signin> & { expires_in?: number }) | undefined;
  if (!token(result?.access_token) || !token(result.refresh_token) || result.refresh_token === prior?.refresh_token) throw new Error("ChatGPT returned no new sign-in.");
  const access = claims(result.access_token);
  const id = token(result.id_token) ? result.id_token : undefined;
  const account = claims(id).account ?? access.account ?? prior?.account_id;
  if (!account || (access.account && access.account !== account) || (prior && account !== prior.account_id)) throw new Error("ChatGPT returned a sign-in for another account.");
  const expires = access.expires ?? (typeof result.expires_in === "number" ? Date.now() + result.expires_in * 1000 : undefined);
  if (!expires || !Number.isFinite(expires) || expires <= Date.now()) throw new Error("ChatGPT returned no valid expiry.");
  return JSON.stringify({ version: 1, access_token: result.access_token, refresh_token: result.refresh_token, id_token: id ?? prior?.id_token, account_id: account, expires_at_ms: expires });
}

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

/** ChatGPT's words in an error's body: its `detail` (a string, or `{ message }`) or `error.message`, else the start. */
function codexWords(body: string): string {
  try {
    const v = JSON.parse(body) as { detail?: unknown; error?: unknown };
    for (const said of [v.detail, v.error]) {
      const message = typeof said === "object" && said !== null ? (said as { message?: unknown }).message : said;
      if (typeof message === "string" && message.trim() !== "") return message.replace(/\s+/gu, " ").trim().slice(0, 300);
    }
  } catch {}
  return body.trim().split("\n")[0]?.slice(0, 300) || "no reason given";
}

/** A turn's events that show the model at work (it answered), and those that end it refused. */
const ANSWERED = /^response\.(output_|content_part|reasoning|completed)/u;
const FAILED = /^(response\.failed|response\.incomplete|error)$/u;

/** Settings' one tiny Responses probe. No renewal from this path, even on a 401. */
export async function signinTry(text: string, model: string, fetcher: Request = fetch, url = CODEX_RESPONSES_URL, timeoutMs = 30_000): Promise<string | undefined> {
  const s = signin(text);
  if (!s) return "the ChatGPT sign-in held here is invalid: sign in with ChatGPT again";
  const ends = expiresAt(text);
  if (ends !== undefined && ends <= Date.now()) return "the ChatGPT sign-in's access has ended and the workspace hasn't renewed it yet: try again shortly, or sign in with ChatGPT again";
  const mask = (said: string) => said.split(s.access_token).join("…");
  const id = crypto.randomUUID();
  const body = {
    model: codexModel(model) ?? model,
    store: false,
    stream: true,
    instructions: "Reply with OK.",
    input: [
      { role: "user", content: [{ type: "input_text", text: "OK" }] },
    ],
    tool_choice: "none",
    parallel_tool_calls: true,
    include: ["reasoning.encrypted_content"],
  };
  const headers = {
    accept: "text/event-stream",
    authorization: `Bearer ${s.access_token}`,
    "chatgpt-account-id": s.account_id,
    "content-type": "application/json",
    originator: "fleetd",
    "session-id": id,
    "x-client-request-id": id,
  };
  let response: Response;
  try {
    response = await fetcher(url, { method: "POST", redirect: "error", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return mask(`ChatGPT didn't answer: ${(error as Error).message}`);
  }
  if (!response.ok) return mask(`OpenAI refused it (HTTP ${response.status}): ${codexWords(mask(await response.text().catch(() => "")))}`);
  const reader = response.body?.getReader();
  if (reader === undefined) return "ChatGPT sent no response.";
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return "ChatGPT stopped before the model answered.";
      pending = (pending + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n");
      // Server-sent events, one blank line apart: `event: <type>` and `data: <json>`.
      let end: number;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        const event = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = /^data: (.*)$/mu.exec(event)?.[1];
        let parsed: { type?: unknown; response?: { error?: unknown }; error?: unknown; message?: unknown } = {};
        try {
          parsed = data ? (JSON.parse(data) as typeof parsed) : {};
        } catch {}
        const type = /^event: (\S+)$/mu.exec(event)?.[1] ?? (typeof parsed.type === "string" ? parsed.type : "");
        if (FAILED.test(type)) {
          const said = parsed.response?.error ?? parsed.error ?? parsed;
          return mask(`OpenAI refused it: ${codexWords(mask(JSON.stringify({ error: said })))}`);
        }
        if (ANSWERED.test(type)) return undefined;
      }
    }
  } catch (error) {
    return mask(`ChatGPT stopped answering: ${(error as Error).message}`);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
