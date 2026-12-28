// Composio's API as fleetd's own client asks for it (fleetd/hub/google/composio): a session runs only its own tool
// list, on the account it was opened for, and with the
// project's "OAuth user verification" set (`verifier`) a sign-in someone allowed waits until it is completed.
import { GOOGLE_SCOPES } from "fleetd/hub/google/composio";

export const KEY = "ak_standin-0123456789abcdef";

export type Held = { userId: string; authConfigId: string; callbackUrl: string; active: boolean; failed?: boolean; /** The project it was made in; none, the one of `KEY`. */ project?: string; scope: string; sub?: string; email?: string };
type Session = { userId: string; accountId: string; tools?: string[] };

export function standin() {
  let n = 0;
  const held = new Map<string, Held>();
  const sessions = new Map<string, Session>();
  /** What each `session_uri` completes, once. */
  const waiting = new Map<string, string>();
  const it = {
    /** The keys it takes, each with its project: one reaches nothing of another's. `null`: a key without the permissions fleetd needs. */
    keys: new Map<string, string | null>([[KEY, "one"]]),
    /** Of those keys, the ones that may not look at a connected account. */
    blind: new Set<string>(),
    /** Each project's auth configs a person made there, by id: the toolkit it is for. */
    authConfigs: new Map<string, { project: string; toolkit: string }>(),
    /** Where each project's deliveries go, once asked. */
    deliveries: new Map<string, { id: string; webhook_url: string; enabled_events: string[]; version: string; secret: string }>(),
    /** What Composio holds, by account id. */
    held,
    /** Every session still open there. */
    sessions,
    /** Each tool run: on which account, with what. */
    ran: [] as { accountId: string; tool: string; arguments: unknown }[],
    /** What tells of new mail: one for an account and its search, asked for again or not. */
    triggers: new Map<string, { accountId: string; userId: string; query: string; interval: number; url?: string; /** As `Held` has it. */ project?: string }>(),
    /** It takes no trigger, as for a key without that permission. */
    noTriggers: false,
    /** The accounts whose access was revoked at Google. */
    revoked: [] as string[],
    /** How often a sign-in, a session and an auth config were made. */
    made: { links: 0, sessions: 0, authConfigs: 0 },
    /** What a tool's run answers, by its name there: a promise answers once it is there. */
    data: {} as Record<string, unknown>,
    /** What it answers to a run or a question of a session instead. */
    fails: undefined as { status: number; body: unknown } | undefined,
    /** It answers nothing but 503. */
    down: false,
    /** Only what ends an account is answered so. */
    endingDown: false,
    /** Asked before each request is answered, which waits for it. */
    before: undefined as ((request: { method: string; path: string; key: string }) => unknown) | undefined,
    /** Once a sign-in is made, before the answer that says so. */
    linked: undefined as (() => unknown) | undefined,
    /** Once, before it answers the next completion: waits, or answers something else instead. */
    completing: undefined as (() => Promise<Response | undefined>) | undefined,
    /** The project's "OAuth user verification": where a browser goes once its person allowed the access. */
    verifier: undefined as string | undefined,
    /** A person at `link` (Google's screen) allows the access, or cancels: where their browser is sent. */
    allow(link: string, cancel = false): string {
      const id = new URL(link).pathname.slice(1);
      const account = held.get(id);
      if (!account) throw new Error(`no sign-in ${id}`);
      const back = new URL(cancel || it.verifier === undefined ? account.callbackUrl : it.verifier);
      if (!cancel && it.verifier !== undefined) {
        const uri = `session__${crypto.randomUUID()}`;
        waiting.set(uri, id);
        back.searchParams.set("session_uri", uri);
        return back.href;
      }
      account.active = !cancel;
      for (const [k, v] of Object.entries(cancel ? { status: "failed", error: "access_denied" } : { status: "success" })) back.searchParams.set(k, v);
      back.searchParams.set("connected_account_id", id);
      return back.href;
    },
    /** The account the last sign-in made. */
    last: () => `ca_${n}`,
    url: "",
    stop: () => server.stop(true),
  };
  const no = (status: number, code: number, message: string) => Response.json({ error: { message, code, status } }, { status });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = (request.method === "POST" ? await request.json().catch(() => ({})) : {}) as Record<string, any>;
      const key = request.headers.get("x-api-key") ?? "";
      await it.before?.({ method: request.method, path, key });
      const project = it.keys.get(key);
      if (project === undefined) return no(401, 801, `Invalid API key ${key}`);
      if (project === null) return no(403, 0, `Insufficient permissions for ${key}`);
      const mine = (id: string) => {
        const one = held.get(id);
        return one && (one.project ?? "one") === project ? one : undefined;
      };
      if (it.down) return no(503, 0, `down for ${key}`);
      if (path === "/api/v3.1/trigger_instances/GOOGLESUPER_NEW_MESSAGE/upsert") {
        if (it.noTriggers) return no(403, 0, "Insufficient permissions");
        const [accountId, query] = [String(body.connected_account_id), String(body.trigger_config?.query)];
        if (mine(accountId)?.userId !== body.user_id) return no(404, 606, "Connected account not found");
        const same = [...it.triggers].find(([, t]) => t.accountId === accountId && t.query === query)?.[0];
        const trigger = same ?? `ti_${crypto.randomUUID().slice(0, 12)}`;
        it.triggers.set(trigger, { accountId, userId: body.user_id, query, interval: body.polling_interval, ...(project === "one" ? {} : { project }), ...(body.egress_url === undefined ? {} : { url: body.egress_url }) });
        return Response.json({ trigger_id: trigger, type: "poll", polling_interval: body.polling_interval }, { status: 201 });
      }
      const [, managed] = /^\/api\/v3\.1\/trigger_instances\/manage\/([^/]+)$/.exec(path) ?? [];
      if (managed !== undefined) return (it.triggers.get(managed)?.project ?? "one") === project && it.triggers.delete(managed) ? Response.json({ trigger_id: managed }) : no(410, 0, "Trigger is gone");
      if (path === "/api/v3.1/webhook_subscriptions") {
        if (it.noTriggers) return no(403, 0, "Insufficient permissions");
        const has = it.deliveries.get(project);
        if (request.method === "GET") return Response.json({ items: has ? [has] : [] });
        const made = { id: `ws_${project}`, webhook_url: body.webhook_url, enabled_events: body.enabled_events, version: body.version, secret: `whsec_${crypto.randomUUID()}` };
        it.deliveries.set(project, made);
        return Response.json(made, { status: 201 });
      }
      const [, area, id, act] = /^\/api\/v3\.1\/(auth_configs|connected_accounts|tool_router\/session)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path) ?? [];
      if (area === "auth_configs") {
        const own = it.authConfigs.get(id ?? "");
        if (id !== undefined) return own?.project === project ? Response.json({ id, toolkit: { slug: own.toolkit } }) : no(404, 0, "Auth config not found");
        if (request.method === "GET") return Response.json({ items: [] });
        return Response.json({ auth_config: { id: `ac_${++it.made.authConfigs}` } }, { status: 201 });
      }
      if (area === "connected_accounts") {
        if (id === "link") {
          it.made.links++;
          held.set(`ca_${++n}`, { userId: body.user_id, authConfigId: body.auth_config_id, callbackUrl: body.callback_url, active: false, scope: GOOGLE_SCOPES.join(" "), project });
          const made = `ca_${n}`;
          await it.linked?.();
          return Response.json({ redirect_url: `https://connect.example/${made}`, connected_account_id: made }, { status: 201 });
        }
        if (id === "complete_auth") {
          const accountId = waiting.get(body.session_uri);
          const account = mine(accountId ?? "");
          waiting.delete(body.session_uri);
          if (!account) return no(404, 606, "auth session not found or expired");
          account.active = account.userId === body.user_id;
          account.failed = !account.active;
          const { completing } = it;
          it.completing = undefined;
          const instead = await completing?.();
          if (instead) return instead;
          return account.active ? Response.json({ connected_account_id: accountId, toolkit_slug: "googlesuper" }) : no(400, 600, "identity mismatch");
        }
        if (it.blind.has(key) && request.method === "GET") return no(403, 0, "Insufficient permissions");
        const account = mine(id ?? "");
        if (!account) return no(404, 606, "Connected account not found");
        if (it.endingDown && (act === "revoke" || request.method === "DELETE")) return no(503, 0, "down");
        if (act === "revoke") {
          if (!account.active) return no(409, 623, "Connection is not in a revocable state");
          account.active = false;
          it.revoked.push(id as string);
        } else if (request.method === "DELETE") held.delete(id as string);
        else return Response.json({ id, user_id: account.userId, status: account.active ? "ACTIVE" : account.failed ? "FAILED" : "INITIATED", data: { scope: account.scope } });
        return Response.json({ success: true });
      }
      if (area !== "tool_router/session") return no(404, 0, `no route ${path}`);
      if (!id) {
        const [accountId] = body.connected_accounts?.googlesuper ?? [];
        if (mine(accountId)?.userId !== body.user_id) return no(400, 4306, `Invalid connected account ids: ${accountId}`);
        const session = `trs_${++it.made.sessions}`;
        sessions.set(session, { userId: body.user_id, accountId, ...(body.tools ? { tools: body.tools.googlesuper.enable } : {}) });
        return Response.json({ session_id: session }, { status: 201 });
      }
      const session = sessions.get(id);
      if (!session) return no(404, 0, "Session not found");
      if (request.method === "DELETE") return Response.json({ success: sessions.delete(id) });
      if (it.fails) return Response.json(it.fails.body, { status: it.fails.status });
      if (act === "proxy_execute") {
        if (session.tools) return no(403, 4327, "Proxy execution is disabled for toolkit 'googlesuper'");
        return Response.json({ status: 200, data: { sub: held.get(session.accountId)?.sub ?? `sub-${session.accountId}`, email: held.get(session.accountId)?.email ?? `person${session.accountId.slice(3)}@example.com`, email_verified: true } });
      }
      if (!session.tools?.includes(body.tool_slug)) return no(400, 4310, "Tool not in enabled list");
      if (!held.get(session.accountId)?.active) return no(400, 4302, "No active connection");
      it.ran.push({ accountId: session.accountId, tool: body.tool_slug, arguments: body.arguments });
      const data = body.tool_slug in it.data ? await it.data[body.tool_slug] : body.tool_slug === "GOOGLESUPER_FETCH_EMAILS" ? { messages: [{ messageId: "m1", messageText: `mail of ${session.accountId}` }] } : { id: "m2", threadId: "t2" };
      return Response.json({ data, error: null, result_type: "completed" });
    },
  });
  it.url = `http://127.0.0.1:${server.port}/api/v3.1`;
  return it;
}

/** Answers of the real one's: Google's own refusals come back as 200. */
export const google = (status_code: number, error: string) => ({ status: 200, body: { data: { status_code }, error, result_type: "failed" } });
export const refusal = (status: number, message: string) => ({ status, body: { error: { message, status } } });
