import { expect, it } from "vitest";
import { CONNECT_RETURN, connectService, type ConnectPorts, githubLine } from "./connectService";
import type { McpServer } from "./desktop";

const server = (name: string, over: Partial<McpServer> = {}): McpServer => ({
  scope: { kind: "global" }, name, enabled: true, roles: { lead: true, writers: true, reviewers: true },
  transport: { type: "http", url: name === "google" ? "https://workspace.google.com/" : "https://mcp.notion.com/mcp" }, headers: [], updatedAt: "2026-12-24T10:00:00.000Z",
  ...(name === "google" ? { provider: "composio" as const } : {}), ...over,
});
const oauth = (status: "connected" | "signed_out") => ({ status, issuer: "https://issuer.example", signedInAt: "2026-12-20T10:00:00.000Z" });

function phone(over: { team?: McpServer[]; google?: object; agree?: boolean; back?: string; done?: object } = {}) {
  const calls: { tool: string; input: unknown }[] = [];
  const opened: string[] = [];
  const answers: Record<string, unknown> = {
    mcp_servers_get: { global: over.team ?? [], project: [], projects: [], google: over.google ?? { available: true, needsKey: false, several: true } },
    google_connect: { url: "https://google.example/start", server: "google" },
    mcp_oauth_start: { authorizeUrl: "https://notion.example/start", redirectUri: "x", next: "" },
    oauth_finish: over.done ?? { ok: true, title: "", text: "" },
  };
  const ports: ConnectPorts = {
    call: ((tool: string, input: unknown) => (calls.push({ tool, input }), Promise.resolve({ ok: true, output: tool === "mcp_server_set" ? { server: input } : answers[tool] }))) as never,
    hub: "devbox:4710",
    agree: () => Promise.resolve(over.agree ?? true),
    browse: (url, back) => (opened.push(`${url} ${back}`), Promise.resolve(over.back === undefined ? { type: "cancel" } : { type: "success", url: over.back })),
  };
  return { ports, calls, opened, tools: () => calls.map((c) => c.tool) };
}

it("signs in to Google in the system's window, and finishes with what came back", async () => {
  const p = phone({ back: `${CONNECT_RETURN}?state=s&code=c` });
  expect(await connectService(p.ports, "google")).toBeUndefined();
  expect(p.calls[1]).toEqual({ tool: "google_connect", input: { hubUrl: "http://devbox:4710", returnTo: CONNECT_RETURN, add: true } });
  expect(p.opened).toEqual([`https://google.example/start ${CONNECT_RETURN}`]);
  expect(p.calls[2]).toEqual({ tool: "oauth_finish", input: { returned: "?state=s&code=c" } });
});

it("opens nothing until the person agrees, and says nothing when they leave", async () => {
  const no = phone({ agree: false });
  expect(await connectService(no.ports, "google")).toBeUndefined();
  expect(no.tools()).toEqual(["mcp_servers_get"]);
  const left = phone();
  expect(await connectService(left.ports, "google")).toBeUndefined();
  expect(left.tools()).toEqual(["mcp_servers_get", "google_connect"]);
});

it("adds a named service once, and signs in again to one that is signed out", async () => {
  const first = phone({ back: `${CONNECT_RETURN}?state=s&code=c` });
  await connectService(first.ports, "notion");
  expect(first.tools()).toEqual(["mcp_servers_get", "mcp_server_set", "mcp_oauth_start", "oauth_finish"]);
  const again = phone({ team: [server("notion", { oauth: oauth("signed_out") })] });
  await connectService(again.ports, "notion");
  expect(again.tools()).toEqual(["mcp_servers_get", "mcp_oauth_start"]);
  const google = phone({ team: [server("google", { oauth: oauth("signed_out") })] });
  await connectService(google.ports, "google");
  expect(google.calls[1]?.input).toMatchObject({ server: "google" });
});

it("starts Context.dev sign-in even without a challenge and reuses a saved treg URL without its slash", async () => {
  const first = phone();
  await connectService(first.ports, "context");
  expect(first.calls[1]?.input).toMatchObject({ name: "context", transport: { url: "https://mcp.context.dev/mcp" } });
  expect(first.calls[2]).toMatchObject({ tool: "mcp_oauth_start", input: { name: "context" } });
  const treg = phone({ team: [server("work", { transport: { type: "http", url: "https://treg.to/mcp" } })] });
  await connectService(treg.ports, "treg");
  expect(treg.calls[1]).toMatchObject({ tool: "mcp_oauth_start", input: { name: "work" } });
  const fresh = phone();
  await connectService(fresh.ports, "treg");
  expect(fresh.calls[1]?.input).toMatchObject({ transport: { url: "https://treg.to/mcp/" } });
});

it("says why it can't", async () => {
  expect(await connectService(phone({ team: [server("google", { enabled: false, oauth: oauth("connected") })] }).ports, "google")).toContain("it's off or this bot doesn't have it");
  expect(await connectService(phone({ google: { available: true, needsKey: true } }).ports, "google")).toContain("Composio API key");
  expect(await connectService(phone({ google: { available: false } }).ports, "google")).toBe("This workspace can't connect Google.");
  expect(await connectService(phone({ back: `${CONNECT_RETURN}?state=s&error=access_denied`, done: { ok: false, title: "", text: "Google said no." } }).ports, "google")).toBe("Google said no.");
});

it("says where GitHub is connected, or who can, in one line", () => {
  const at = { repo: "acme/web", admin: true, admins: ["Priya"], cloud: true };
  expect(githubLine(at)).toBe("Open this chat at app.fleetd.dev to connect GitHub for acme/web.");
  expect(githubLine({ ...at, cloud: false, repo: undefined })).toBe("Open this chat in fleetd on a computer to connect GitHub.");
  expect(githubLine({ ...at, admin: false })).toBe("Ask Priya to connect GitHub for acme/web.");
});
