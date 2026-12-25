// `mcp_oauth_start`: a person opens the sign-in of a saved server; `sign_ins_get`, `sign_ins_set` and
// `https_address_add`: where sign-ins come back to (sign_ins.ts), changed only from an owner's or admin's device.
// `mcp_oauth_start` is only a person's: any one for the team's service that takes no key (D592), which a bot's server
// of that kind becomes as its sign-in opens; for any other, one who may change the server. `oauth_finish`: the app that
// started a sign-in, here or to Google, says its browser came back; only the device that started it finishes it.
import { ToolError } from "../../shared/errors.ts";
import { openSealed } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { administrator, allowsEverywhere } from "../people/tools.ts";
import { mcpServers } from "../mcp_servers/index.ts";
import { checkScope, mayChange, notFound, projectOf, teamOr } from "../mcp_servers/tools.ts";
import { finish as finishGoogle, signingIn as googleSigningIn } from "../google/index.ts";
import { finish, hubBoxKey, hubBoxPublic, start, teamable, teamScope, urlOf } from "./index.ts";
import { hubUrlsAt } from "../pair/urls.ts";
import { httpsFront } from "./https_front.ts";
import { NeedsHttps } from "./oauth.ts";
import { addHttps, type Return, returnFor, returnPageOn, setSignIns, signIns } from "./sign_ins.ts";

/** mcp_oauth_start's refusal when the service takes only an https callback: the app offers the https button. */
export const NEEDS_HTTPS = "needs_https";

/** Where sign-ins come back to is the whole workspace's: an owner's or admin's device, with admin on every machine
 * and not on some. Never an agent's key, whatever it grants. */
function requireAdmin(hub: Hub, caller: Caller): void {
  if (!allowsEverywhere(caller, "admin")) {
    throw new ToolError("forbidden", "Where sign-ins come back to is workspace-wide: it needs Admin on every machine.", "Ask an owner or admin of the workspace.");
  }
  if (administrator(hub, caller) === undefined) {
    throw new ToolError("forbidden", "Only an owner's or admin's device changes where sign-ins come back to.", "Ask an owner or admin of the workspace: it is in the app's Connections.");
  }
}

export function register(tools: Registry): void {
  tools.add("sign_ins_get", (hub) => signIns(hub));
  tools.add("sign_ins_set", (hub, caller, input) => (requireAdmin(hub, caller), setSignIns(hub, input)));
  tools.add("https_address_add", (hub, caller) => (requireAdmin(hub, caller), addHttps(hub)));
  tools.add("mcp_oauth_start", async (hub, caller, input) => {
    const scope = checkScope(input.scope);
    const found = teamOr(hub, scope, input.name);
    if (found?.provider !== undefined) throw new ToolError("invalid", `${input.name} doesn't sign in this way.`, "google_connect opens its sign-in.");
    // Any person signs the team in to a service that takes no key (D592); a server with keys of its own is changed
    // only by who may change it.
    if (scope.kind === "global" && found !== undefined && teamable(found)) {
      if (caller.kind !== "human" || caller.person === undefined) throw new ToolError("forbidden", "Only a person signs the team in to a service.");
    } else {
      mayChange(caller, scope);
      projectOf(hub, scope);
    }
    if (!found) throw notFound(scope, input.name);
    const returnTo = appReturn(input.returnTo);
    // A bot's server that signs in is the team's from now on: one sign-in for every bot.
    const server = await teamScope(hub, found, caller.person?.personId);
    if (!urlOf(server)) {
      throw new ToolError(
        "invalid",
        `${input.name} is a command; only a server reached by URL signs in.`,
        "Give a command server its key in its environment instead.",
      );
    }
    const back = await redirectUri(hub, caller, input.hubUrl);
    const redirect = back.redirect;
    let own: { id: string; secret?: string } | undefined;
    if (input.client) {
      let secret: string | undefined;
      if (input.client.sealedSecret !== undefined) {
        const opened = (() => {
          try {
            return openSealed(hubBoxKey(hub), new Uint8Array(Buffer.from(input.client.sealedSecret, "base64")));
          } catch {
            return null;
          }
        })();
        let text: string | undefined;
        try {
          text = opened ? new TextDecoder("utf-8", { fatal: true }).decode(opened) : undefined;
        } catch {
          text = undefined;
        }
        if (text === undefined) {
          throw new ToolError(
            "invalid",
            "The client secret wasn't sealed to this workspace's key.",
            "Type it again: the app seals it to the key mcp_oauth_start gives.",
          );
        }
        secret = text.trim();
      }
      own = { id: input.client.clientId.trim(), ...(secret !== undefined ? { secret } : {}) };
    }
    let started;
    try {
      started = await start(hub, server, redirect, own, { by: caller.keyId, returnTo });
    } catch (e) {
      if (e instanceof NeedsHttps) {
        // One line, and the one fix the app offers as a button (reason needs_https).
        throw new ToolError(
          "failed",
          `Couldn't sign in to ${input.name}: it needs the workspace on an https address.`,
          returnPageOn(hub) ? "Give the workspace an https address, then sign in again." : "Turn on the sign-in return page in Connections, or give the workspace an https address.",
          NEEDS_HTTPS,
        );
      }
      throw new ToolError("failed", `Couldn't sign in to ${input.name}: ${(e as Error).message}.`, "Check the URL. If the service gives keys instead, add the server with one.");
    }
    if ("signIn" in started) {
      return {
        authorizeUrl: started.signIn,
        redirectUri: redirect,
        scope: server.scope,
        next: "Open authorizeUrl in the person's browser. Once they sign in, it comes to returnTo: call oauth_finish with its query, and the server's oauth shows connected (event mcp.oauth); then test it.",
      };
    }
    let boxPubKey: string;
    try {
      boxPubKey = hubBoxPublic(hub);
    } catch (e) {
      throw new ToolError("failed", `The workspace's box key can't be read: ${(e as Error).message}.`);
    }
    return {
      redirectUri: redirect,
      scope: server.scope,
      needsClient: { issuer: started.needsClient, boxPubKey, ...(started.known !== undefined ? { known: started.known } : {}) },
      next:
        started.known !== undefined
          ? "fleetd's return address changed: the person puts redirectUri in their OAuth client at the service, then start again with client (known.clientId; no secret keeps the one the workspace holds)."
          : "The service lets no app register itself: make an OAuth client there allowing redirectUri, then start again with client.",
    };
  });
  tools.add("oauth_finish", (hub, caller, input) => finished(hub, caller, input.returned));
}

const NOT_YOURS = new ToolError("forbidden", "Only the device that started this sign-in finishes it.", "Start the sign-in again from this device.");

/**
 * `oauth_finish`: the starting app's word that the browser came back to it with `returned`, the query the service gave
 * it. The hub's return pages send every browser on to that app's own address on its computer, so in anyone else's
 * browser nothing arrives; and only the key that started the sign-in is answered. The answer is what the tab says.
 */
async function finished(hub: Hub, caller: Caller, returned: string): Promise<{ ok: boolean; title: string; text: string }> {
  if (caller.kind !== "human") throw new ToolError("forbidden", "Only a person's device finishes a sign-in.");
  const query = new URLSearchParams(returned);
  const state = query.get("state");
  if (!state) throw new ToolError("invalid", "returned has no sign-in state.", "Pass the query the browser came back with, as it is.");
  // The service's description, else its error code.
  const e = query.get("error");
  const described = query.get("error_description")?.trim();
  const error = e === null ? undefined : described ? described : `\`${e}\``;
  const done = await finish(hub, state, query.get("code") ?? undefined, error, caller.keyId);
  if ("notYours" in done) throw NOT_YOURS;
  if ("connected" in done) {
    const rest = done.onMachine
      ? "Go back to fleetd: it tests the connection and asks which tools its lead may use without asking."
      : "Its machine is offline: the lead gets it once the machine is back. You can go back to fleetd.";
    return { ok: true, title: `Signed in to ${done.connected}`, text: `${rest} You can close this tab.` };
  }
  if ("failed" in done) return { ok: false, title: done.name !== undefined ? `Signing in to ${done.name} failed` : "Sign-in failed", text: done.failed.replaceAll("`", "") };
  if (!googleSigningIn(hub, state)) {
    return { ok: false, title: "Sign-in failed", text: "This sign-in link was already used, or replaced by a newer one. Start the sign-in again from fleetd." };
  }
  const google = await finishGoogle(hub, state, caller, query);
  if ("notYours" in google) throw NOT_YOURS;
  if ("account" in google) return { ok: true, title: `${google.account} is connected`, text: "Go back to fleetd. You can close this tab." };
  return { ok: false, title: "Google isn't connected", text: google.failed };
}

/** The phone app's own address, which its sign-in window hands back to it. */
const PHONE_RETURN = "fleetd://oauth/callback";

/**
 * The starting app's own address, where the hub's return pages send the browser on: 127.0.0.1 on a computer, which in
 * anyone else's browser is their own, or the phone app's. An app that names none is too old to finish a sign-in.
 */
export function appReturn(returnTo: string | undefined): string {
  if (returnTo === undefined) {
    throw new ToolError("invalid", "This version of fleetd can't finish a sign-in to a connected service.", "Update fleetd, then sign in again.");
  }
  if (returnTo === PHONE_RETURN) return returnTo;
  let u: URL | undefined;
  try {
    u = new URL(returnTo);
  } catch {
    u = undefined;
  }
  if (!u || returnTo.length > 200 || u.href !== returnTo || u.protocol !== "http:" || u.hostname !== "127.0.0.1" || u.port === "" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
    throw new ToolError("invalid", "returnTo isn't the app's own address.", `Pass http://127.0.0.1:<port>/<path>, where the app listens for the browser, or on a phone ${PHONE_RETURN}.`);
  }
  return returnTo;
}

/**
 * Where the service sends the browser back (sign_ins.ts `returnFor`): `<hub>/oauth/callback` at the hub's https address,
 * or fleetd's return page, which forwards to the address the app reaches the hub by, or that address itself. The
 * callback finds its sign-in by its state, so the app, still on http, carries on by itself.
 */
export async function redirectUri(hub: Hub, caller: Caller, appUrl: string | undefined): Promise<Return> {
  return returnFor(hub, await returnAddress(hub, caller, appUrl));
}

const originOf = (url: string): string | undefined => {
  const at = url.includes("://") ? url : `http://${url}`;
  return URL.canParse(at) ? new URL(at).origin : undefined;
};

/**
 * The workspace's address for `caller`'s sign-in to come back to, as its app reaches it: one the workspace has as its
 * own (its `--url`, those its pair links carry, its https front), or any that an owner's device names, as where the
 * workspace is reached is theirs to say. Any other is refused: it could be anyone's.
 */
export async function returnAddress(hub: Hub, caller: Caller, appUrl: string | undefined): Promise<URL> {
  const at = workspaceAddress(hub, appUrl);
  if (appUrl === undefined || administrator(hub, caller)?.role === "owner") return at;
  const own = [hub.url(), ...(await hubUrlsAt(hub)), await httpsFront(hub)];
  if (own.some((url) => url !== undefined && originOf(url) === at.origin)) return at;
  throw new ToolError(
    "forbidden",
    `The workspace doesn't have ${at.host} as an address of its own, so a sign-in can't come back there.`,
    "Ask an owner of the workspace to sign in to this service, or to start the workspace with --url set to the address you reach it at.",
  );
}

/** The workspace's address as the app reaches it, else the hub's own. */
export function workspaceAddress(hub: Hub, appUrl: string | undefined): URL {
  let base = appUrl !== undefined ? appUrl.trim() : hub.url();
  if (!base.includes("://")) base = `http://${base}`;
  let parsed: URL | undefined;
  try {
    parsed = new URL(base);
  } catch {
    parsed = undefined;
  }
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new ToolError("invalid", `${base} isn't the workspace's address.`, "Pass hubUrl as the app reaches the workspace: http://<host>:<port>.");
  }
  return parsed;
}
