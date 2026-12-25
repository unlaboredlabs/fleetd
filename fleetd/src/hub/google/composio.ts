// The Google connection's provider today: Composio's API as fleetd uses it, over the `http` and key its caller gives
// (the hub's own, or fleetd's cloud). One sign-in covers the five apps. No error carries the key, and the one line
// logged here is a refusal's tool and code. Only the server calls this: an agent gets the text of a tool's answer and
// nothing else.
import { createHash } from "node:crypto";
import type { ToolAbout } from "../../shared/contracts.ts";
import { ENDED_EVENT, type Mail, MAIL_EVENT, MAIL_TRIGGER, mailOf } from "./deliveries.ts";
import { GOOGLE_SLUGS, googleAbout, googleAction, googleCall, googleFile, googleResult, type GoogleApp, MAIL_LOOK, mailText } from "./tools.ts";

/** Composio's API, in its US region: its shared Google app is offered nowhere else. */
export const COMPOSIO_URL = "https://backend.composio.dev/api/v3.1";
const TOOLKIT = "googlesuper";

const G = "https://www.googleapis.com/auth/";
/** What Google's screen asks for: the narrowest Composio's shared app may ask. Google refuses it anything less for
 * Gmail and Drive, and with `drive.file` a bot couldn't read a file the person already has. */
export const GOOGLE_SCOPES: readonly string[] = ["https://mail.google.com/", `${G}calendar.events`, `${G}drive`, `${G}documents`, `${G}spreadsheets`, `${G}userinfo.email`];
/** What lets an app work, any one of them: Google's Docs and Sheets take Drive's access too. */
const NEEDS: [GoogleApp, string[]][] = [
  ["Gmail", ["https://mail.google.com/"]],
  ["Calendar", [`${G}calendar.events`]],
  ["Drive", [`${G}drive`]],
  ["Docs", [`${G}documents`, `${G}drive`]],
  ["Sheets", [`${G}spreadsheets`, `${G}drive`]],
];
export const GOOGLE_APPS: readonly GoogleApp[] = NEEDS.map(([app]) => app);

/** The apps the person left unticked on Google's screen. */
export const missingApps = (granted: string): GoogleApp[] => {
  const has = new Set(granted.split(/\s+/));
  return NEEDS.filter(([, any]) => !any.some((s) => has.has(s))).map(([app]) => app);
};

/** A person as Composio knows them: it keeps this in its logs, so it says nothing about who they are. */
export const composioUser = (workspace: string, person: string) => `fleetd-${createHash("sha256").update(JSON.stringify([workspace, person])).digest("hex").slice(0, 40)}`;

/**
 * Why a call failed: `expired` (only signing in again helps), `scope` (its app was left unticked, by what was
 * granted), `quota` and `rate` (the plan's calls used up, or too many at once), `bad_key` (the workspace's key),
 * `refused` (Google's no, or arguments that can't work), `gone` (what it names isn't there), `failed` (anything else; a later try may work).
 */
export type ComposioKind = "expired" | "scope" | "quota" | "rate" | "bad_key" | "refused" | "gone" | "failed";
export class ComposioError extends Error {
  constructor(
    readonly kind: ComposioKind,
    message: string,
    /** How long to wait before another try, when the service said. */
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

/** All a key needs. The service sets a key's permissions as it is made, never after. */
const KEY_LACKS =
  "The Composio key is missing a permission. Create one with read and write access to Auth configs and Connected accounts, and write access to Session management and Session tool execution.";

/** What new mail as it comes needs besides: a key without it still reads mail, so the caller looks on a timer. */
export const KEY_CANT_WATCH = "The Composio key can't hear of new mail as it comes. That takes one with read and write access to Triggers and Webhook subscriptions as well.";

/** What one look brings, and of each mail's text. */
export const MAIL_PAGE = 50;
export const MAIL_TEXT_MAX = 4000;
const TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 90_000;
/** For a call that changes something and has no clear answer. */
const UNSURE = "This may or may not have been done. Look in Google before you try it again.";
const FILE_MAX = 2 * 1024 * 1024;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export type GoogleAccount = { userId: string; active: boolean; missing: GoogleApp[] };
/** `session`: what the last run gave back, kept beside the connection; it spares a call when it still fits. */
export type GoogleRun = { authConfigId: string; userId: string; accountId: string; session?: string; tool: string; arguments: unknown };

/** The connection a call runs as. */
export type GoogleAs = Omit<GoogleRun, "tool" | "arguments">;
/** A watch for new mail. `pushed`: Google tells the service at once; else the service looks on a timer of minutes. */
export type MailWatch = { triggerId: string; pushed: boolean };
/** Where the project's deliveries go and what signs them. */
export type Deliveries = { id: string; url: string; secret: string };

/** The service's codes for an account that isn't signed in (4302), or isn't there or isn't this person's (4306). */
const ENDED = [4302, 4306];
const codeOf = (r: { body: Json }) => Number(obj(r.body.error).code ?? NaN);

/** Google's own codes for a refusal: fixed words, safe to say and to log. The first one an answer has is its reason. */
const REASONS = [
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "insufficientPermissions",
  "insufficientFilePermissions",
  "requiredAccessLevel",
  "forbiddenForNonOrganizer",
  "forbiddenForServiceAccounts",
  "calendarUsageLimitsExceeded",
  "sharingRateLimitExceeded",
  "userRateLimitExceeded",
  "rateLimitExceeded",
  "dailyLimitExceeded",
  "quotaExceeded",
  "storageQuotaExceeded",
  "cannotDownloadFile",
  "exportSizeLimitExceeded",
  "invalidSharingRequest",
  "domainPolicy",
  "accessNotConfigured",
  "SERVICE_DISABLED",
  "PERMISSION_DENIED",
  "forbidden",
];

/** A session's mark: one made for another tool list isn't used again. */
const LIST = createHash("sha256").update(GOOGLE_SLUGS.join()).digest("hex").slice(0, 12);

export function composio(o: { key: string; http: (url: string, init?: RequestInit) => Promise<Response>; baseUrl?: string }) {
  const base = (o.baseUrl ?? COMPOSIO_URL).replace(/\/+$/, "");
  /** Text of the service's or Google's as a person may read it: short, and never with the key in it. */
  const words = (v: unknown) => (str(v) ?? "").split(o.key).join("…").replace(/\s+/g, " ").trim().slice(0, 300);

  async function send(method: string, path: string, body?: Json, timeoutMs = TIMEOUT_MS): Promise<{ status: number; body: Json; retryAfter?: number }> {
    let res: Response;
    let text: string;
    try {
      res = await o.http(`${base}${path}`, {
        method,
        headers: { "x-api-key": o.key, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch {
      throw new ComposioError("failed", "The Google connection's service didn't answer. Try again in a minute.");
    }
    let parsed: Json = {};
    try {
      parsed = obj(JSON.parse(text));
    } catch {
      // Not its API's answer: its status says what it was.
    }
    const wait = Number(res.headers.get("retry-after") ?? NaN);
    return { status: res.status, body: parsed, ...(Number.isFinite(wait) && wait > 0 ? { retryAfter: Math.ceil(wait) } : {}) };
  }

  /** The error of an answer that isn't a success. */
  function errorOf(r: { status: number; body: Json; retryAfter?: number }): ComposioError {
    const said = words(obj(r.body.error).message);
    if (r.status === 401) return new ComposioError("bad_key", "Composio didn't accept the key.");
    if (r.status === 403) return new ComposioError("bad_key", KEY_LACKS);
    if (r.status === 402 || /quota|usage limit|plan limit/i.test(said)) return new ComposioError("quota", "This month's Google calls are used up.");
    if (r.status === 429) return new ComposioError("rate", `Google is getting too many calls right now. Try again in ${r.retryAfter ?? 60} seconds.`, r.retryAfter ?? 60);
    // Its own words name the account: these don't.
    if (r.status === 400 && ENDED.includes(codeOf(r))) return new ComposioError("expired", "Google's sign-in has ended.");
    if (r.status === 404) return new ComposioError("gone", said || "It isn't there any more.");
    if (r.status >= 400 && r.status < 500) return new ComposioError("refused", said || `The Google connection's service refused the call (${r.status}).`);
    return new ComposioError("failed", "The Google connection's service had a problem. Try again in a minute.");
  }

  async function call(method: string, path: string, body?: Json, timeoutMs?: number): Promise<Json> {
    const r = await send(method, path, body, timeoutMs);
    if (r.status < 200 || r.status > 299) throw errorOf(r);
    return r.body;
  }
  /** A call of the service's triggers and deliveries: a 403 is a permission the rest of the connection does without. */
  async function trigger(method: string, path: string, body?: Json): Promise<Json> {
    const r = await send(method, path, body);
    if (r.status === 403) throw new ComposioError("refused", KEY_CANT_WATCH);
    if (r.status < 200 || r.status > 299) throw errorOf(r);
    return r.body;
  }
  const need = (v: unknown): string => {
    const s = str(v);
    if (s === undefined) throw new ComposioError("failed", "The Google connection's service gave an answer fleetd can't read.");
    return s;
  };
  const accountPath = (id: string) => `/connected_accounts/${encodeURIComponent(id)}`;
  const sessionPath = (id: string) => `/tool_router/session/${encodeURIComponent(id)}`;

  const open = async (c: { authConfigId?: string; userId: string; accountId: string }, tools: boolean) =>
    need(
      (
        await call("POST", "/tool_router/session", {
          user_id: c.userId,
          toolkits: { enable: [TOOLKIT] },
          ...(c.authConfigId === undefined ? {} : { auth_configs: { [TOOLKIT]: c.authConfigId } }),
          // Pinned: with none named the service takes any of this user's connections.
          connected_accounts: { [TOOLKIT]: [c.accountId] },
          ...(tools ? { tools: { [TOOLKIT]: { enable: GOOGLE_SLUGS } }, preload: { tools: "all" } } : {}),
          manage_connections: { enable: false },
          workbench: { enable: false },
          search: { enable: false },
          execute: { enable_multi_execute: false },
          instant: false,
        })
      ).session_id,
    );

  /** What a connection is now, by the service and never by the address a browser came back on. */
  async function account(accountId: string): Promise<GoogleAccount> {
    const r = await call("GET", accountPath(accountId));
    return { userId: need(r.user_id), active: r.status === "ACTIVE", missing: missingApps(str(obj(r.data).scope) ?? "") };
  }

  /** What a tool's own answer says went wrong: the service answers 200 whatever Google said. */
  async function refusal(r: Json, app: GoogleApp, c: GoogleRun): Promise<ComposioError> {
    const code = Number(obj(r.data).status_code ?? NaN);
    const said = words(r.error) || words(obj(r.data).message);
    if (code === 401 || /invalid_grant|invalid credentials|token (has been )?(expired|revoked)/i.test(said)) return new ComposioError("expired", "Google's sign-in has ended.");
    if (code === 403) {
      const answer = JSON.stringify([r.error, r.data]);
      const scope = /insufficient[^"]*scope|SCOPE_INSUFFICIENT|insufficientPermissions/i.test(answer);
      const reason = REASONS.find((x) => new RegExp(`\\b${x}\\b`).test(answer)) ?? (scope ? "insufficientPermissions" : undefined);
      console.warn(`google: ${c.tool} was refused by Google (403 ${reason ?? "no reason"})`);
      // Its app left unticked, or a tool that needs more than fleetd asks for: what was granted tells.
      if (scope && (await account(c.accountId).catch(() => undefined))?.missing.includes(app)) return new ComposioError("scope", `${app} wasn't allowed when this Google account signed in.`);
      return new ComposioError("refused", `Google refused this action${reason === undefined ? "" : ` (${reason})`}.`);
    }
    if (code === 429) return new ComposioError("rate", "Google is getting too many calls right now. Try again in 60 seconds.", 60);
    if (code === 404) return new ComposioError("gone", said || "Google has nothing there.");
    return new ComposioError("refused", said || "Google refused the call.");
  }

  /** A file's text from the link the service gave: it opens with no key, so it is fetched here and never passed on. */
  async function text(url: string): Promise<string> {
    if (!url.startsWith("https://")) throw new ComposioError("failed", "The file couldn't be read.");
    try {
      const res = await o.http(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok || res.body === null) throw new Error("no file");
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        parts.push(part);
        size += part.length;
        // What an answer carries is far less: the rest is left where it is.
        if (size > FILE_MAX) break;
      }
      return Buffer.concat(parts).subarray(0, FILE_MAX).toString("utf8");
    } catch {
      throw new ComposioError("failed", "The file couldn't be read. Try again in a minute.");
    }
  }

  /** One call of the service's, in the session kept for it or a new one: the answer's data and the session to keep. */
  async function exec(c: GoogleRun, made: { slug: string; arguments: Json; app: GoogleApp }, reads: boolean): Promise<{ data: unknown; session: string }> {
    const run = (id: string) =>
      send("POST", `${sessionPath(id)}/execute`, { tool_slug: made.slug, arguments: made.arguments }, RUN_TIMEOUT_MS).catch((e: unknown) => {
        throw reads ? e : new ComposioError("failed", UNSURE);
      });
    const kept = c.session?.startsWith(`${LIST}:`) === true ? c.session.slice(LIST.length + 1) : undefined;
    let id = kept ?? (await open(c, true));
    let r = await run(id);
    // The kept session is gone or no longer fits: nothing ran, so a fresh one takes the call.
    if (kept !== undefined && (r.status === 404 || (r.status === 400 && [...ENDED, 4310].includes(codeOf(r))))) {
      id = await open(c, true);
      r = await run(id);
    }
    // Whatever changes something may have happened though no answer says so: tried again, a mail would go twice.
    if (r.status >= 500 && !reads) throw new ComposioError("failed", UNSURE);
    if (r.status < 200 || r.status > 299) throw errorOf(r);
    if (r.body.result_type !== "completed" || str(r.body.error) !== undefined) throw await refusal(r.body, made.app, c);
    return { data: r.body.data, session: `${LIST}:${id}` };
  }

  return {
    /** The auth config the sign-ins use: this key's one with exactly our scopes, made when there is none. Throws
     * `bad_key` for a key that doesn't work, so this is the key's test too. */
    async authConfig(): Promise<string> {
      const wanted = [...GOOGLE_SCOPES].sort().join();
      const found = await call("GET", `/auth_configs?toolkit_slug=${TOOLKIT}&limit=100`);
      for (const item of Array.isArray(found.items) ? found.items.map(obj) : []) {
        const scopes = obj(item.credentials).scopes;
        const has = (Array.isArray(scopes) ? scopes.map(String) : (str(scopes) ?? "").split(/[\s,]+/)).filter(Boolean).sort().join();
        if (has === wanted && item.is_composio_managed === true && item.status !== "DISABLED") return need(item.id);
      }
      const made = await call("POST", "/auth_configs", {
        toolkit: { slug: TOOLKIT },
        auth_config: { type: "use_composio_managed_auth", name: "fleetd Google", credentials: { scopes: GOOGLE_SCOPES.join(",") } },
      });
      return need(obj(made.auth_config).id);
    },
    /** Whether the key works with an auth config of the workspace's own. */
    async checkAuthConfig(id: string): Promise<void> {
      const slug = obj((await call("GET", `/auth_configs/${encodeURIComponent(id)}`)).toolkit).slug;
      if (slug !== TOOLKIT) throw new ComposioError("refused", `That auth config isn't for Composio's ${TOOLKIT} toolkit.`);
    },
    /** One sign-in: the address to open, good for one try of about ten minutes. */
    async link(c: { authConfigId: string; userId: string; callbackUrl: string }): Promise<{ url: string; accountId: string }> {
      const r = await call("POST", "/connected_accounts/link", { auth_config_id: c.authConfigId, user_id: c.userId, callback_url: c.callbackUrl });
      const url = need(r.redirect_url);
      if (!url.startsWith("https://")) throw new ComposioError("failed", "The Google connection's service gave an address fleetd won't open.");
      return { url, accountId: need(r.connected_account_id) };
    },
    /** Ends a sign-in whose browser came back with a session: only for the person who began it. */
    async completeAuth(c: { userId: string; sessionUri: string }): Promise<{ accountId: string }> {
      return { accountId: need((await call("POST", "/connected_accounts/complete_auth", { user_id: c.userId, session_uri: c.sessionUri })).connected_account_id) };
    },
    account,
    /** Whose Google account it is: `id` is Google's own and never changes, an address can. Asked once, as a sign-in
     * ends, in a session of its own that can reach all the person allowed: it is deleted whatever happens. */
    async who(c: { userId: string; accountId: string }): Promise<{ id: string; email: string }> {
      const session = await open(c, false);
      try {
        const r = await call("POST", `${sessionPath(session)}/proxy_execute`, { toolkit_slug: TOOLKIT, endpoint: "https://openidconnect.googleapis.com/v1/userinfo", method: "GET" });
        const data = obj(r.data);
        if (r.status !== undefined && r.status !== 200) throw new ComposioError("failed", "Google didn't say whose account it is. Try again.");
        return { id: need(data.sub), email: need(data.email) };
      } finally {
        await send("DELETE", sessionPath(session)).catch(() => undefined);
      }
    },
    /** Runs one of the fixed tools (tools.ts) and gives what the agent reads, and the session to keep. */
    async execute(c: GoogleRun): Promise<{ text: string; session: string }> {
      const made = googleCall(c.tool, c.arguments);
      if (!made.ok) throw new ComposioError("refused", made.message);
      const { data, session } = await exec(c, made, googleAction(c.tool, c.arguments) === "read");
      const file = googleFile(c.tool, data);
      return { text: googleResult(c.tool, data, file === undefined ? undefined : await text(file), c.arguments), session };
    },
    /** What the approval card of a call says of the thing it names by an id alone: nothing when the call names all
     * itself, or Google doesn't say. */
    async about(c: GoogleRun): Promise<{ about?: ToolAbout; session?: string }> {
      const look = googleAbout(c.tool, c.arguments);
      const made = googleCall(c.tool, c.arguments);
      if (look === undefined || !made.ok) return {};
      // Under its own name: a refusal of this read, logged, isn't the call's.
      const { data, session } = await exec({ ...c, tool: look.slug }, { ...look, app: made.app }, true);
      const about = look.shape(data);
      return { session, ...(about === undefined ? {} : { about }) };
    },
    /** Has the service tell of new mail that matches `query`, at `url` or else where the project's deliveries go. The
     * same account and query may give the watch there already is: it ends for all who hold it. */
    async watchMail(c: { userId: string; accountId: string; query: string; url?: string }): Promise<MailWatch> {
      const r = await trigger("POST", `/trigger_instances/${MAIL_TRIGGER}/upsert`, {
        user_id: c.userId,
        connected_account_id: c.accountId,
        trigger_config: { query: c.query },
        // Minutes, where the service looks at Gmail by itself instead of being told: the least it takes, at the same price.
        polling_interval: 1,
        ...(c.url === undefined ? {} : { egress_url: c.url }),
      });
      return { triggerId: need(r.trigger_id), pushed: r.type === "webhook" };
    },
    /** Ends a watch; one already gone has ended. */
    async unwatchMail(triggerId: string): Promise<void> {
      const r = await send("DELETE", `/trigger_instances/manage/${encodeURIComponent(triggerId)}`);
      if ((r.status < 200 || r.status > 299) && ![404, 409, 410].includes(r.status)) throw r.status === 403 ? new ComposioError("refused", KEY_CANT_WATCH) : errorOf(r);
    },
    /** The project's one deliveries setting: made for `url` when there is none. One made for something else is used as
     * it is, its address left alone (each watch names its own); without mail among its events it can't be. */
    async deliveries(url: string): Promise<Deliveries> {
      const wanted = [MAIL_EVENT, ENDED_EVENT];
      const read = (r: Json): Deliveries => ({ id: need(r.id), url: need(r.webhook_url), secret: need(r.secret) });
      const listed = await trigger("GET", "/webhook_subscriptions?limit=50");
      const found = Array.isArray(listed.items) ? listed.items.map(obj) : [];
      const has = found.find((s) => s.webhook_url === url) ?? found[0];
      if (has === undefined) return read(await trigger("POST", "/webhook_subscriptions", { webhook_url: url, enabled_events: wanted, version: "V3" }));
      const events = Array.isArray(has.enabled_events) ? has.enabled_events.map(String) : [];
      if (has.webhook_url === url && (!wanted.every((e) => events.includes(e)) || has.version !== "V3")) {
        return read(await trigger("PATCH", `/webhook_subscriptions/${encodeURIComponent(need(has.id))}`, { enabled_events: [...new Set([...events, ...wanted])], version: "V3" }));
      }
      if (!events.includes(MAIL_EVENT) || has.version !== "V3") throw new ComposioError("refused", "The Composio project already sends its events elsewhere, without new mail among them.");
      return read(has);
    },
    /** The mails that match `query` and came at `sinceMs` or later, newest first, each with the start of its text. One
     * call of Google's; `page` gives the older ones of the same look, when there are more. */
    async mailSince(c: GoogleAs, query: string, sinceMs: number, page?: string): Promise<{ mails: Mail[]; page?: string; session: string }> {
      const { data, session } = await exec(
        { ...c, tool: MAIL_LOOK, arguments: {} },
        { slug: MAIL_LOOK, app: "Gmail", arguments: { query: `${query} after:${Math.floor(sinceMs / 1000)}`, max_results: MAIL_PAGE, verbose: true, include_payload: false, ...(page === undefined ? {} : { page_token: page }) } },
        true,
      );
      const listed = obj(data).messages;
      const mails = (Array.isArray(listed) ? listed : []).filter((m) => !(Array.isArray(obj(m).labelIds) && (obj(m).labelIds as unknown[]).includes("DRAFT"))).flatMap((m) => mailOf(m) ?? []);
      const next = str(obj(data).nextPageToken);
      return {
        mails: mails.map((m) => ({ ...m, text: mailText(m.text ?? "").slice(0, MAIL_TEXT_MAX) })).sort((x, y) => y.atMs - x.atMs),
        ...(next === undefined ? {} : { page: next }),
        session,
      };
    },
    /** Ends the access at Google, for the whole Google account: only when no other connection uses it. False when
     * there was nothing left to end. */
    async revoke(accountId: string): Promise<boolean> {
      const r = await send("POST", `${accountPath(accountId)}/revoke`, {});
      if (r.status >= 200 && r.status < 300) return true;
      if ([400, 404, 409].includes(r.status)) return false;
      throw errorOf(r);
    },
    /** Removes the connection at the service; one already gone is removed. */
    async remove(accountId: string): Promise<void> {
      const r = await send("DELETE", accountPath(accountId));
      if ((r.status < 200 || r.status > 299) && r.status !== 404) throw errorOf(r);
    },
  };
}
export type Composio = ReturnType<typeof composio>;
