import { describe, expect, it } from "vitest";
import { IPC } from "../shared/channels";
import { parseRequest } from "../shared/ipc";
import { cancelGithubApp, createGithubApp, postPage } from "./github";

type Sent = { tool: string; input: Record<string, unknown> };

const MANIFEST = JSON.stringify({ name: "fleetd on devbox", url: "http://devbox:4790" });
const APP = {
  appId: 4242,
  slug: "fleetd-on-devbox",
  name: "fleetd on devbox",
  clientId: "Iv1.devbox",
  htmlUrl: "https://github.com/apps/fleetd-on-devbox",
  settingsUrl: "https://github.com/settings/apps/fleetd-on-devbox",
  owner: "devbox-test",
  createdAt: "2026-12-11T00:00:00Z",
};
const INSTALLED = { ...APP, installations: [{ installationId: 7, account: "devbox-test", allRepositories: false, repositoryCount: 1, repositories: ["devbox-test/web"] }] };
const ME = { login: "devbox-test", userId: 99, connectedAt: "2026-12-11T00:00:00Z" };

/** A hub with the App `app` (none: none yet), answering each GitHub tool as the trip needs it. */
const hub = (sent: Sent[], opts: { app?: object; manifest?: string; create?: string } = {}) => {
  let app = opts.app;
  let me: object | undefined;
  return ((tool: string, input: unknown) => {
    sent.push({ tool, input: input as Record<string, unknown> });
    const ok = (output: object) => Promise.resolve({ ok: true as const, output });
    const no = (message: string) => Promise.resolve({ ok: false as const, error: { code: "failed", message } });
    if (tool === "github_app_get") return ok({ authorizeUrl: "https://github.com/login/oauth/authorize", permissions: [], ...(app ? { app } : {}), ...(me ? { me } : {}) });
    if (tool === "github_app_manifest") return opts.manifest !== undefined ? no(opts.manifest) : ok({ postTo: "https://github.com/settings/apps/new", manifest: MANIFEST, name: "fleetd on devbox" });
    if (tool === "github_app_create") {
      if (opts.create !== undefined) return no(opts.create);
      app = APP;
      return ok({ app: APP, installUrl: `${APP.htmlUrl}/installations/new` });
    }
    if (tool === "github_connect") {
      me = ME;
      return ok({ me: ME });
    }
    if (tool === "github_app_test") {
      app = INSTALLED;
      return ok({ app: INSTALLED });
    }
    return no(`no ${tool}`);
  }) as Parameters<typeof createGithubApp>[1];
};

/** What GitHub does with each of its pages the browser reaches: the loopback address it sends the browser back to. */
type GitHub = (page: URL) => URL | null;

/**
 * A browser that opens main's page and follows it: its redirects, the form it posts to GitHub, and GitHub's answers
 * (`github`), until a page that goes nowhere. `seen` keeps every GitHub page reached and the last page shown.
 */
const browser = (github: GitHub, seen: { github: URL[]; last?: string }) => async (start: string) => {
  let at: URL | null = new URL(start);
  for (let hop = 0; at !== null && hop < 12; hop++) {
    if (at.hostname !== "127.0.0.1") {
      seen.github.push(at);
      at = github(at);
      continue;
    }
    const r = await fetch(at, { redirect: "manual" });
    const location = r.headers.get("location");
    if (location !== null) {
      at = new URL(location);
      continue;
    }
    const page = await r.text();
    const action = /action="([^"]+)"/u.exec(page)?.[1]?.replaceAll("&#38;", "&");
    if (action !== undefined) {
      at = new URL(action);
      continue;
    }
    seen.last = `${String(r.status)} ${page}`;
    at = null;
  }
};

/** GitHub as it chains the trip: the form makes the App, its install signs the installer in at once. */
const gitHub =
  (base: () => string, install: (state: string | null) => Record<string, string>, signIn?: (q: URLSearchParams) => Record<string, string>): GitHub =>
  (page) => {
    const back = (path: string, q: Record<string, string>) => {
      const u = new URL(path, base());
      for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
      return u;
    };
    if (page.pathname === "/settings/apps/new") return back("/created", { code: "manifest-code", state: page.searchParams.get("state") ?? "" });
    if (page.pathname.endsWith("/installations/new")) return back("/github/callback", install(page.searchParams.get("state")));
    if (page.pathname === "/login/oauth/authorize" && signIn) {
      const q = page.searchParams;
      return new URL(`${q.get("redirect_uri") ?? ""}?${new URLSearchParams(signIn(q)).toString()}`);
    }
    return null;
  };

/** Opens the trip at `open`, remembering its base for GitHub's redirects. */
const opener = (make: (base: () => string) => GitHub, seen: { github: URL[]; last?: string }) => {
  let base = "";
  const go = browser(
    make(() => base),
    seen,
  );
  return async (url: string) => {
    base = new URL(url).origin;
    await go(url);
  };
};

describe("Connect GitHub, self-hosted, in one trip", () => {
  it("takes the IPC requests it is given, and nothing else", () => {
    expect(parseRequest(IPC.githubAppCreate, ["hub", { name: "fleetd on devbox" }]).ok).toBe(true);
    expect(parseRequest(IPC.githubAppCreate, ["hub", { name: "fleetd on devbox", organization: "acme" }]).ok).toBe(true);
    expect(parseRequest(IPC.githubAppCreate, ["hub", { name: "a name far longer than GitHub takes for an App" }]).ok).toBe(false);
    expect(parseRequest(IPC.githubAppCreate, ["hub", { name: "x", organization: "not/an org" }]).ok).toBe(false);
    expect(parseRequest(IPC.githubAppCreate, ["hub", { name: "x", code: "c" }]).ok).toBe(false);
    expect(parseRequest(IPC.githubAppCancel, []).ok).toBe(true);
  });

  it("makes the App, installs it and signs the admin in, in one browser trip", async () => {
    const sent: Sent[] = [];
    const seen: { github: URL[]; last?: string } = { github: [] };
    const open = opener((base) => gitHub(base, (state) => ({ code: "user-code", installation_id: "7", setup_action: "install", state: state ?? "" })), seen);
    const out = await createGithubApp({ name: "fleetd on devbox", organization: "acme" }, hub(sent), open);
    expect(out).toMatchObject({ ok: true, output: { app: { installations: [{ account: "devbox-test" }] }, me: { login: "devbox-test" } } });
    expect(sent.map((x) => x.tool)).toEqual(["github_app_get", "github_app_manifest", "github_app_create", "github_connect", "github_app_test", "github_app_get"]);
    const asked = sent[1]?.input ?? {};
    expect(asked["organization"]).toBe("acme");
    expect(String(asked["redirect"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/created$/u);
    expect(String(asked["callback"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/github\/callback$/u);
    expect(sent[2]?.input).toEqual({ code: "manifest-code" });
    // GitHub's own sign-in after the install: no verifier, and the redirect it went to.
    expect(sent[3]?.input).toEqual({ code: "user-code", redirectUri: asked["callback"] });
    // Two GitHub pages: its form, and the install, which came back signed in.
    expect(seen.github.map((u) => u.pathname)).toEqual(["/settings/apps/new", "/apps/fleetd-on-devbox/installations/new"]);
    expect(seen.last).toContain("GitHub is connected");
  });

  it("signs in through fleetd's own PKCE sign-in when the install comes back without the trip's state", async () => {
    const sent: Sent[] = [];
    const seen: { github: URL[]; last?: string } = { github: [] };
    const open = opener(
      (base) =>
        gitHub(
          base,
          () => ({ code: "unproven", installation_id: "7", setup_action: "install" }),
          (q) => ({ code: "signed-in", state: q.get("state") ?? "" }),
        ),
      seen,
    );
    const out = await createGithubApp({ name: "fleetd on devbox" }, hub(sent), open);
    expect(out.ok).toBe(true);
    const connects = sent.filter((x) => x.tool === "github_connect");
    expect(connects).toHaveLength(1);
    expect(connects[0]?.input["code"]).toBe("signed-in");
    expect(String(connects[0]?.input["codeVerifier"])).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const authorize = seen.github.at(-1);
    expect(authorize?.pathname).toBe("/login/oauth/authorize");
    expect(authorize?.searchParams.get("client_id")).toBe("Iv1.devbox");
    expect(authorize?.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("picks up a half-made App at its install page", async () => {
    const sent: Sent[] = [];
    const seen: { github: URL[]; last?: string } = { github: [] };
    const open = opener((base) => gitHub(base, (state) => ({ code: "user-code", setup_action: "install", state: state ?? "" })), seen);
    const out = await createGithubApp({ name: "fleetd on devbox" }, hub(sent, { app: APP }), open);
    expect(out.ok).toBe(true);
    expect(sent.map((x) => x.tool)).not.toContain("github_app_manifest");
    expect(seen.github[0]?.pathname).toBe("/apps/fleetd-on-devbox/installations/new");
  });

  it("ends each short way in one plain line: cancelled, taken, an organization's approval, a timeout", async () => {
    const seen: { github: URL[]; last?: string } = { github: [] };
    const denied = opener((base) => gitHub(base, () => ({ error: "access_denied", error_description: "The user has denied your application access." })), seen);
    expect(await createGithubApp({ name: "fleetd on devbox" }, hub([]), denied)).toMatchObject({
      ok: false,
      error: { code: "cancelled", message: "The sign-in was cancelled on GitHub." },
    });
    const asked = opener((base) => gitHub(base, () => ({ setup_action: "request" })), seen);
    expect(await createGithubApp({ name: "fleetd on devbox", organization: "acme" }, hub([]), asked)).toMatchObject({
      ok: false,
      error: { code: "approval", message: "An owner of the organization has to approve fleetd on GitHub first." },
    });
    expect(seen.last).toContain("Waiting for approval");
    const taken = await createGithubApp({ name: "fleetd on devbox" }, hub([], { create: "GitHub refused (422): Name is already taken" }), opener((base) => gitHub(base, () => ({})), seen));
    expect(taken).toMatchObject({ ok: false, error: { code: "taken", message: "GitHub already has an App with that name." } });
    const slow = await createGithubApp({ name: "fleetd on devbox" }, hub([]), () => Promise.resolve(), 200);
    expect(slow).toMatchObject({ ok: false, error: { code: "timeout", message: "GitHub didn't finish in time." } });
  });

  it("stops at Cancel, and refuses GitHub's answer without the trip's state", async () => {
    const sent: Sent[] = [];
    let page = "";
    const waiting = createGithubApp({ name: "fleetd on devbox" }, hub(sent), async (url) => {
      const forged = new URL("/created?code=manifest-code&state=forged", url);
      page = String((await fetch(forged)).status);
      cancelGithubApp();
    });
    expect(await waiting).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(page).toBe("400");
    expect(sent.map((x) => x.tool)).toEqual(["github_app_get", "github_app_manifest"]);
  });

  it("answers only at its own address: a site whose name was pointed at 127.0.0.1 can't read the trip's state", async () => {
    const { get } = await import("node:http");
    /** GET / on the trip's port, as a browser that reached it under the name `host`. */
    const read = (url: string, host: string) =>
      new Promise<{ status: number; page: string }>((resolve, reject) => {
        const { port } = new URL(url);
        get({ host: "127.0.0.1", port, path: "/", headers: { host: `${host}:${port}` } }, (res) => {
          let page = "";
          res.on("data", (chunk: Buffer) => (page += chunk.toString("utf8")));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, page }));
        }).on("error", reject);
      });
    const seen: Record<string, { status: number; page: string }> = {};
    const waiting = createGithubApp({ name: "fleetd on devbox" }, hub([]), async (url) => {
      for (const host of ["rebound.example", "127.0.0.1", "localhost"]) seen[host] = await read(url, host);
      cancelGithubApp();
    });
    expect(await waiting).toMatchObject({ ok: false, error: { code: "cancelled" } });
    // The first page holds the state GitHub's answer must carry (/created): only this computer's own names get it.
    expect(seen["127.0.0.1"]).toMatchObject({ status: 200, page: expect.stringContaining("?state=") as string });
    expect(seen["localhost"]?.status).toBe(200);
    expect(seen["rebound.example"]?.status).toBe(404);
    expect(seen["rebound.example"]?.page).not.toContain("state=");
  });

  it("escapes the manifest into the form", () => {
    const page = postPage("https://github.com/settings/apps/new", "s", `{"name":"<b>&"}`);
    expect(page).not.toContain("<b>");
    expect(page).toContain("&#60;b&#62;&#38;");
  });
});
