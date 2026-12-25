// The services a person connects to fleetd with their own sign-in, by the name an `ask` block's `connect` says: what
// each is called, the pages of its own that the connection stands in for, so no bot asks for a password there, and
// its hosted MCP server. Google has none: the workspace reaches it itself (`provider`). Pure: the hub, the cloud and
// the apps share it.
import type { AskBlock, McpServer } from "./contracts.ts";

export type Connect = NonNullable<AskBlock["connect"]>;

export const CONNECTS = {
  google: {
    label: "Google",
    sites: ["google.com", "accounts.google.com", "mail.google.com", "gmail.com", "calendar.google.com", "drive.google.com", "docs.google.com", "sheets.google.com"],
    url: undefined,
  },
  notion: { label: "Notion", sites: ["notion.so", "notion.com"], url: "https://mcp.notion.com/mcp" },
  paper: { label: "Paper", sites: ["paper.design", "app.paper.design"], url: "https://mcp.paper.design" },
} satisfies Record<Connect, { label: string; sites: string[]; url: string | undefined }>;

/** The step before Google's own page, which never opens without it. Its words are the person's own: change them only
 * when they say so. */
export const CONNECT_STEP = {
  title: "Connect Google",
  text: "Your bots will be able to use your Gmail, Calendar, Drive, Docs and Sheets.",
  composioUrl: "https://composio.dev",
  termsUrl: "https://composio.dev/terms",
} as const;

/** What a settled ask says in its button's place. */
export const connectedLine = (service: Connect): string => `${CONNECTS[service].label} is connected`;

/** The service whose own page `host` is. */
export function connectFor(host: string): Connect | undefined {
  const site = host.toLowerCase().replace(/^www\./u, "");
  return (Object.keys(CONNECTS) as Connect[]).find((c) => CONNECTS[c].sites.includes(site));
}

/** A URL as two that reach the same server compare: host in lower case, no trailing slash, no query. */
export const urlKey = (url: string): string | null => {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return null;
  }
};

/** The service a saved server is a connection to; none for any other server. */
export function connectOf(server: Pick<McpServer, "provider" | "transport">): Connect | undefined {
  if (server.provider !== undefined) return "google";
  const key = server.transport.type === "stdio" ? null : urlKey(server.transport.url);
  return key === null ? undefined : (Object.keys(CONNECTS) as Connect[]).find((c) => urlKey(CONNECTS[c].url ?? "") === key);
}

type Reached = Pick<McpServer, "provider" | "transport" | "oauth" | "headers">;
/** The service a server reaches: signed in to, or saved by hand with a key of its own. */
export const reaches = (server: Reached): Connect | undefined =>
  (server.oauth === undefined ? (server.headers ?? []).length > 0 : server.oauth.status === "connected") ? connectOf(server) : undefined;

/** The service a server that is on reaches. */
export const connectedTo = (server: Reached & Pick<McpServer, "enabled">): Connect | undefined => (server.enabled ? reaches(server) : undefined);
