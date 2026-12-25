// The Connect button of a bot's ask, on the phone: signs the team in to the service in the system's own sign-in window,
// which hands its address back to this app, and this phone finishes it. The hub tells the bot, and the ask says so.
import { adminWho, CONNECT_STEP, type Connect, connectOf, CONNECTS, type HubError, NAMED, namedInput, reaches } from "./desktop";
import type { Session } from "./session";

/** Where the sign-in window ends: the phone's own address (hub/mcp_oauth/tools.ts takes this one alone). */
export const CONNECT_RETURN = "fleetd://oauth/callback";
const ON_COMPUTER = "in Connections on a computer";

export interface ConnectPorts {
  readonly call: Session["call"];
  /** The workspace's address, as this phone reaches it. */
  readonly hub: string;
  /** Who Google's connection runs through, said before its page opens; whether to go on. */
  readonly agree: (title: string, text: string) => Promise<boolean>;
  readonly browse: (url: string, back: string) => Promise<{ readonly type: string; readonly url?: string }>;
}

const words = (e: HubError) => (e.fix === undefined ? e.message : `${e.message} ${e.fix}`);

/**
 * GitHub's trip goes through a browser that is signed in to the workspace, which this app isn't: where to make it, in
 * the same chat, or who can. `admins`: the people who may, for one who may not.
 */
export const githubLine = (at: { readonly repo?: string | undefined; readonly admin: boolean; readonly admins: readonly string[]; readonly cloud: boolean }): string => {
  const what = `connect GitHub${at.repo === undefined ? "" : ` for ${at.repo}`}`;
  if (!at.admin) return `Ask ${adminWho(at.admins)} to ${what}.`;
  return `Open this chat ${at.cloud ? "at app.fleetd.dev" : "in fleetd on a computer"} to ${what}.`;
};

/** Connects `service`; why it didn't, or nothing once it is, or was left. */
export async function connectService({ call, hub, agree, browse }: ConnectPorts, service: Exclude<Connect, "github">): Promise<string | undefined> {
  const { label } = CONNECTS[service];
  const read = await call("mcp_servers_get", { allProjects: true });
  if (!read.ok) return words(read.error);
  const { global: team, projects = [], google } = read.output;
  const has = [...team, ...projects].filter((s) => connectOf(s) === service);
  if (has.some((s) => reaches(s) !== undefined)) return `${label} is connected, but it's off or this bot doesn't have it. Change that ${ON_COMPUTER}.`;
  const back = { hubUrl: hub.includes("://") ? hub : `http://${hub}`, returnTo: CONNECT_RETURN };
  let url: string;
  if (service === "google") {
    if (google?.available !== true) return "This workspace can't connect Google.";
    if (google.needsKey === true) return `An owner or admin first adds the workspace's Composio API key, ${ON_COMPUTER}.`;
    if (!(await agree(CONNECT_STEP.title, `${CONNECT_STEP.text} This connection runs through Composio.`))) return undefined;
    const again = has.find((s) => s.oauth?.signedInAt !== undefined);
    const started = await call("google_connect", { ...back, ...(google.several === undefined ? {} : again !== undefined ? { server: again.name } : google.several ? { add: true } : {}) });
    if (!started.ok) return words(started.error);
    url = started.output.url;
  } else {
    let server = has[0];
    const entry = NAMED.find((n) => n.id === service);
    if (server === undefined && entry !== undefined) {
      const saved = await call("mcp_server_set", namedInput(entry, { kind: "global" }, team.map((s) => s.name)));
      if (!saved.ok) return words(saved.error);
      server = saved.output.server;
    }
    if (server === undefined) return `Connect ${label} ${ON_COMPUTER}.`;
    const started = await call("mcp_oauth_start", { scope: server.scope, name: server.name, ...back });
    if (!started.ok) return words(started.error);
    if (started.output.authorizeUrl === undefined) return `${label} needs more to sign in. Connect it ${ON_COMPUTER}.`;
    url = started.output.authorizeUrl;
  }
  const result = await browse(url, CONNECT_RETURN);
  // A workspace on fleetd cloud finishes on its own page; this window then closes with no address.
  if (result.type !== "success" || result.url === undefined) return undefined;
  const at = result.url.indexOf("?");
  const done = await call("oauth_finish", { returned: at < 0 ? "" : result.url.slice(at) });
  return !done.ok ? words(done.error) : done.output.ok ? undefined : done.output.text;
}
