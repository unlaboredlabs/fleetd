// The native app's way in, on this computer alone: a stand-in for fleetd cloud's accounts service with made-up people,
// and throwaway workspaces of this checkout behind it, each on a home of its own under $TMPDIR.
//
//   bun app/native/qa/accounts.ts [port]     (4801 unless given)
//   → {"accounts":"http://127.0.0.1:4801","own":"http://127.0.0.1:…"}
//   FLEETD_NATIVE_ACCOUNTS=http://127.0.0.1:4801 FLEETD_NATIVE_HOME=$(mktemp -d) cargo run
//
// The sign-in page offers one person for each way it can go; `&as=<person>` on its address picks one with no click.
//   ada    is in Northwind
//   robin  is in no workspace, invited to two, and may make one
//   sam    is in no workspace, invited to none, and may make one
//   kit    is refused by the service
//   none   comes back without signing in
// `own` is the workspace a person runs themselves. For it and each cloud one (`?hub=own`, the default, or its name):
//   POST /qa/code    a pairing code, as `fleetd pair` prints
//   POST /qa/down, /qa/up    stops listening and ends its connections, and back at the same address
//   POST /qa/revoke  revokes every key it gave out
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AccountsAcceptOutput,
  AccountsFailure,
  AccountsInvitation,
  AccountsSignInInput,
  AccountsSignInOutput,
  AccountsTeam,
} from "../../desktop/src/shared/contracts/contracts.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "native-qa-"));
process.env.FLEETD_HOME = root;
const { chat } = await import("../../../fleetd/src/hub/chat/index.ts");
const { start } = await import("../../../fleetd/src/hub/chat/loops.ts");
const { serve } = await import("../../../fleetd/src/hub/http/index.ts");
const { pairCodes } = await import("../../../fleetd/src/hub/pair/codes.ts");
const { build } = await import("../../../fleetd/src/hub/serve/index.ts");

/** A workspace with two bots and a little history in each. */
const workspace = (name: string) => {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  const { hub, tools } = build(home, { host: "127.0.0.1", port: 0 });
  start(hub);
  const machineId = "devbox";
  hub.db.conn
    .query("INSERT INTO machines (machine_id, data) VALUES (?, ?)")
    .run(machineId, JSON.stringify({ machineId, name: machineId, nodeVersion: "1.0.0", status: "online", lastSeenAt: new Date(0).toISOString() }));
  const lastActivityAt = new Date().toISOString();
  const threads = { idle: 0, running: 0, waiting: 0, failed: 0 };
  for (const [projectId, title, ask, reply] of [
    ["website", "Website", "Can you make the pricing page load faster?", "Done. The page now loads in **0.8 s**, down from 2.4 s: the three hero images were sent at full size."],
    ["billing", "Billing", "Which invoices failed last night?", "Two of 418: both cards had expired. I've drafted a note to each customer for you to read first."],
  ] as const) {
    const bot = { machineId, projectId };
    hub.db.conn
      .query("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)")
      .run(machineId, projectId, JSON.stringify({ ...bot, title, workspaceRoot: `/work/${projectId}`, lastActivityAt, threads }));
    chat(hub).add(bot, { author: "human", text: ask, source: "ask" });
    chat(hub).finish(chat(hub).add(bot, { author: "lead", streaming: true, source: "reply" }).message, reply);
  }
  let server: ReturnType<typeof serve> | undefined = serve(hub, tools, 0);
  const port = server.port;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    code: () => pairCodes(hub).create(undefined, "admin").code,
    up: () => {
      server ??= serve(hub, tools, port);
    },
    down: async () => {
      await server?.stop(true);
      server = undefined;
    },
    revoke: () => {
      for (const key of hub.auth.keys.list()) if (key.revokedAt === undefined) hub.auth.keys.revoke(key.keyId);
    },
  };
};

const workspaces = new Map(["own", "northwind", "harbour", "juniper", "robin", "sam"].map((name) => [name, workspace(name)]));
const at = (name: string) => {
  const found = workspaces.get(name);
  if (found === undefined) throw new Error(`no workspace called ${name}`);
  return found;
};

const secret = () => randomBytes(24).toString("base64url");
const team = (name: string, made: boolean): AccountsTeam => ({ id: `team_${name}`, name, url: at(name).url, pairingCode: at(name).code(), made });

/** Values given out, each good once: the browser's code, an invitation's `accept`, a `make`. */
const codes = new Map<string, { who: string; challenge: string; redirect: string }>();
const joins = new Map<string, () => AccountsTeam>();
const once = (make: () => AccountsTeam) => {
  const value = secret();
  joins.set(value, make);
  return value;
};
const invited = (name: string, invitedBy: string, role: AccountsInvitation["role"]): AccountsInvitation => ({
  name,
  invitedBy,
  role,
  accept: once(() => team(name, false)),
});

const PEOPLE: Record<string, { line: string; answer?: () => Omit<AccountsSignInOutput, "sessionId"> }> = {
  ada: { line: "Ada, in Northwind", answer: () => ({ email: "ada@example.com", teams: [team("northwind", true)] }) },
  robin: {
    line: "Robin, invited to two workspaces",
    answer: () => ({
      email: "robin@example.com",
      teams: [],
      invitations: [invited("harbour", "ada@example.com", "admin"), invited("juniper", "noor@example.com", "member")],
      make: once(() => team("robin", true)),
    }),
  },
  sam: { line: "Sam, in no workspace", answer: () => ({ email: "sam@example.com", teams: [], make: once(() => team("sam", true)) }) },
  kit: { line: "Kit, whom the service refuses" },
  none: { line: "Go back without signing in" },
};

const refuse = (status: number, code: string, message: string, fix?: string) =>
  Response.json({ code, message, ...(fix === undefined ? {} : { fix }) } satisfies AccountsFailure, { status });

/** The sign-in page: checks its address as the real one does, then sends the browser back as whoever is picked. */
const page = (url: URL): Response => {
  const q = (name: string) => url.searchParams.get(name) ?? "";
  const redirect = q("redirect_uri");
  if (!/^http:\/\/127\.0\.0\.1:\d+\/signin\/callback$/u.test(redirect)) return new Response("redirect_uri", { status: 400 });
  if (q("response_type") !== "code" || q("code_challenge_method") !== "S256" || q("code_challenge").length !== 43 || q("state").length < 16 || q("client_id") === "")
    return new Response("not the app's sign-in address", { status: 400 });
  const who = q("as");
  if (who in PEOPLE) {
    const back = new URL(redirect);
    if (who === "none") back.searchParams.set("error", "access_denied");
    else {
      const code = secret();
      codes.set(code, { who, challenge: q("code_challenge"), redirect });
      back.searchParams.set("code", code);
    }
    back.searchParams.set("state", q("state"));
    return Response.redirect(back.href, 302);
  }
  const links = Object.entries(PEOPLE).map(([name, { line }]) => {
    const as = new URL(url);
    as.searchParams.set("as", name);
    return `<p><a href="${as.pathname}${as.search.replaceAll("&", "&amp;")}">${line}</a></p>`;
  });
  return new Response(`<!doctype html><meta charset="utf-8"><title>Sign in</title><h1>Sign in as</h1>${links.join("")}`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
};

const signIn = (input: AccountsSignInInput): Response => {
  const held = codes.get(input.code);
  codes.delete(input.code);
  const challenge = createHash("sha256").update(input.codeVerifier).digest("base64url");
  if (held === undefined || held.challenge !== challenge || held.redirect !== input.redirectUri || input.deviceName === "")
    return refuse(401, "signin_refused", "That sign-in has run out or was used before.", "Sign in again.");
  const answer = PEOPLE[held.who]?.answer;
  if (answer === undefined) return refuse(403, "signin_closed", "This account can't sign in to fleetd.", "Ask the person who runs your workspace for an invitation.");
  return Response.json({ ...answer(), sessionId: `session_${secret()}` } satisfies AccountsSignInOutput);
};

const joined = (value: unknown, code: string): Response => {
  const make = typeof value === "string" ? joins.get(value) : undefined;
  if (make === undefined) return refuse(401, code, "That has run out or was used before.", "Sign in again.");
  joins.delete(value as string);
  return Response.json({ team: make() } satisfies AccountsAcceptOutput);
};

const service = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.argv[2] ?? 4801),
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET") return url.pathname === "/sign-in" ? page(url) : new Response("not found", { status: 404 });
    // What it was asked, never a code or a key.
    console.error(url.pathname);
    if (url.pathname.startsWith("/qa/")) {
      const hub = at(url.searchParams.get("hub") ?? "own");
      const act = url.pathname.slice(4);
      if (act === "code") return new Response(hub.code());
      if (act !== "up" && act !== "down" && act !== "revoke") return new Response("not found", { status: 404 });
      await hub[act]();
      return new Response(null, { status: 204 });
    }
    const body = (await req.json()) as Record<string, unknown>;
    switch (url.pathname) {
      case "/v1/app/sign-in":
        return signIn(body as AccountsSignInInput);
      case "/v1/app/accept":
        return joined(body.accept, "accept_refused");
      case "/v1/app/team":
        return joined(body.make, "make_refused");
      case "/v1/app/sign-out":
        return new Response(null, { status: 204 });
      default:
        return new Response("not found", { status: 404 });
    }
  },
});

console.log(JSON.stringify({ accounts: `http://127.0.0.1:${String(service.port)}`, own: at("own").url }));
