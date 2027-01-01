import { GROK_5_BETA } from "../../shared/ai_models.ts";
import type { GrokBeta } from "../../shared/sessions.ts";
import type { Fetcher } from "../sandbox/tailnet_fetch.ts";
import type { Effort } from "../../shared/contracts.ts";
import { effortsOf, nearestBelow } from "../../shared/efforts.ts";
import { type AcpSpec, spec as acpSpec } from "./antigravity_spec.ts";
import { signInUrl as printedUrl } from "./sign_in_url.ts";

export { ACP_ENV } from "./antigravity_spec.ts";
export const RUNNER = "grok";
export const TESTED = "2.0.31";
export const RELEASE = {
  version: TESTED,
  url: (target: string) => `https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/agent-host-${TESTED}-${target}`,
  sha256: {
    "linux-x86_64": "096dcc26c625c745dc045761b5ca3025c2c95b954f049af1de4b4af6ec6287fc",
    "linux-aarch64": "a862c2ddf80a818b03730a5077725f46fbe5cc1d1869e0194ceececde086ffc1",
    "macos-x86_64": "456d45b25db31e9e6ff8213c37c5d1bf81b79467b6ac039e38d57063c8ffa830",
    "macos-aarch64": "f2bcda2e0fa5c9a0606d3e52f75ffe0956ee2c999265bbe5273b42c9e0cbf5c0",
  } as Readonly<Record<string, string>>,
};
export const TRANSCRIPT_PATHS = ["agent-host/sessions", "agent-host/data.sqlite"];
export const KEY_ENV = "XAI_API_KEY";
export const ENDPOINT_ENV = "GROK_XAI_API_BASE_URL";
export const DEFAULT_ENDPOINT = "https://api.x.ai/v1";
export const PREFIX = "xai/";
export const grokModel = (model: string): string | undefined =>
  model.startsWith(PREFIX) ? model.slice(PREFIX.length) || undefined : model.startsWith("grok-") ? model : undefined;

export const SIGNIN_FILE = "auth.json";
export const ACCESS_FILE = "access.json";
export const RENEW_BEFORE_MS = 10 * 60_000;
export type Auth = { kind: "key"; key: string; endpoint?: string } | { kind: "signin"; path?: string };

export function signInUrl(text: string): string | undefined {
  const url = printedUrl(text);
  return url && /^https:\/\/(?:cursor\.com\/(?:api\/auth\/login|loginDeepControl)\?|(?:auth\.x\.ai|grok\.com)\/)/u.test(url) ? url : undefined;
}

export function signinSecrets(text: string): [string, string][] {
  const secrets: [string, string][] = [];
  try {
    JSON.parse(text, (name, value: unknown) => {
      if (typeof value === "string" && value && /^(?:key|(?:access|refresh|id)_?token)$/iu.test(name)) {
        secrets.push([/^refresh/iu.test(name) ? "GROK_REFRESH_TOKEN" : "GROK_SIGNIN", value]);
      }
      return value;
    });
  } catch {
    return [];
  }
  return secrets;
}

export const isSignin = (text: string): boolean => signinSecrets(text).some(([name]) => name === "GROK_SIGNIN");
export const signinText = (text: string): string | undefined => isSignin(text) ? JSON.stringify(JSON.parse(text)) : undefined;
export const signinIdentity = (text: string): string => signinSecrets(text).find(([name]) => name === "GROK_REFRESH_TOKEN")?.[1] ?? signinText(text) ?? text.trim();
export const signinAccess = (text: string): string => JSON.stringify(JSON.parse(text), (name, value) => /^refresh_?token$/iu.test(name) ? undefined : value);

export function signinExpiresAt(text: string): number | undefined {
  let expires: number | undefined;
  JSON.parse(text, (_name, value) => {
    if (value && typeof value === "object" && (value.key || value.access_token || value.accessToken)) {
      const end = Date.parse(value.expires_at ?? value.expiresAt);
      const time = Number.isFinite(end) ? end : Date.parse(value.create_time) + 30 * 86_400_000;
      if (Number.isFinite(time)) expires = Math.min(expires ?? Infinity, time);
    }
    return value;
  });
  return expires;
}

// Grok Build's `models` and `agent stdio` both use this fixed Cursor endpoint for
// a subscription. Never run the CLI here: it can spend the single-use refresh token.
export async function grokBeta(text: string, now: number, fetcher: Fetcher = fetch): Promise<GrokBeta | undefined> {
  try {
    const session = JSON.parse(text)?.["cursor::session"];
    if (typeof session?.key !== "string" || !session.key) return;
    const expiresAtMs = signinExpiresAt(JSON.stringify(session));
    if (!expiresAtMs || expiresAtMs <= now) return;
    const response = await fetcher("https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels", {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.key}`,
        "content-type": "application/json",
        "x-cursor-client-type": "cli",
        "x-cursor-client-version": "cli-2026.08.11",
        "x-cursor-host-app-name": "grok-build-headless",
        "user-agent": `grok-shell/${TESTED} (${process.platform}; ${process.arch === "x64" ? "x86_64" : "aarch64"})`,
      },
      body: JSON.stringify({ useModelParameters: true, doNotUseMarkdown: true }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return;
    const { models } = await response.json() as { models?: { name?: unknown; variants?: unknown }[] };
    if (!Array.isArray(models) || !models.length) return;
    // Grok omits models without any runnable variant.
    const access = models.some(m => m?.name === GROK_5_BETA && Array.isArray(m.variants) && m.variants.some(v => v && typeof v === "object"));
    return { access, expiresAtMs };
  } catch {
    // A transport error or an invalid reply can contain credentials. Return no details.
    return undefined;
  }
}

export const renewArgs = () => ["--no-auto-update", "usage"];
export const loginArgs = () => ["--no-auto-update", "login", "--device-auth"];
export const loginEnv = (env: Record<string, string>, home: string) => ({
  ...spawnEnv(env, { kind: "signin" }, home), HOME: home, BROWSER: "true", NO_COLOR: "1", GROK_AUTH_EARLY_INVALIDATION_SECS: String(RENEW_BEFORE_MS / 1000),
});

export function args(model: string, effort: Effort): string[] {
  const id = grokModel(model) ?? model;
  const levels = effortsOf(`${PREFIX}${id}`);
  const reasoning = levels.length ? ["--reasoning-effort", nearestBelow(levels, effort)] : [];
  return ["--no-auto-update", "--trust", "--no-subagents", "--no-memory", "--model", id, ...reasoning, "agent", "stdio"];
}

export function spawnEnv(env: Record<string, string>, auth: Auth, home: string): Record<string, string> {
  if (auth.kind === "key" && !auth.key) throw new Error("Grok Build needs the workspace's xAI key.");
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:GROK_|XAI_|CURSOR_|ANTHROPIC_|OPENAI_|GEMINI_|CLAUDE_CODE_OAUTH_TOKEN)/u.test(name)));
  return {
    ...clean,
    GROK_HOME: home,
    GROK_DISABLE_AUTOUPDATER: "1",
    GROK_SUBAGENTS: "0",
    GROK_MEMORY: "0",
    GROK_GOAL: "0",
    ...(auth.kind === "key" ? { [KEY_ENV]: auth.key, [ENDPOINT_ENV]: auth.endpoint ?? DEFAULT_ENDPOINT }
      : { GROK_AUTH_EARLY_INVALIDATION_SECS: "0", ...(auth.path ? { GROK_AUTH_PATH: auth.path } : {}) }),
  };
}

export function spec(options: Omit<Parameters<typeof acpSpec>[0], "auth"> & { auth: Auth }): AcpSpec {
  const model = grokModel(options.model);
  if (!model) throw new Error(`Not a Grok Build model: ${options.model}`);
  const { compactAt: _, ...common } = acpSpec(options);
  const effort = effortsOf(options.model).length ? common.effort : "";
  return { ...common, agent: RUNNER, model, effort, exactModel: true, authMethod: options.auth.kind === "key" ? "xai.api_key" : "cached_token" };
}
