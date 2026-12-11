// `fleetd github-app [create|test|remove]`: the workspace's own GitHub App, from the workspace's machine, on
// src/hub/github_app. It opens the workspace's database directly; the running workspace reads the App's row at its
// next GitHub call. `create` is Connect GitHub in one trip, as the desktop app does it (app/desktop/src/shared/
// githubTrip.ts): on a loopback port, the App is made from its manifest, installed on the repositories the person picks
// and the workspace's owner signed in to it, its keys going from GitHub straight into the workspace's sealed rows.
// `fleetd init` runs the same trip (`githubOneTrip`): it opens the browser, or shows one link when there is none.
import {
  githubTrip,
  TRIP_LINES,
  TRIP_MS,
  type TripCalls,
  type TripEnd,
  type TripReply,
  tripStart,
} from "../../../app/desktop/src/shared/githubTrip.ts";
import type { GithubApp, PersonId } from "../shared/contracts.ts";
import { systemClock } from "../shared/clock.ts";
import { Hub } from "../hub/api/hub.ts";
import { adoptAuthor, noreplyIdentity } from "../hub/github_app/author.ts";
import { githubApps, type GithubApps, manifest, newAppPage } from "../hub/github_app/index.ts";
import { account, connect } from "../hub/github_app/people.ts";
import type { HubDb } from "../hub/store/db.ts";
import { ArgError, parse } from "./args.ts";
import { eprintln, type GitIdentity, isLiveHubHome, liveHubRefusal, println, readSetup, resolveHome } from "./common.ts";
import { localHostName, machineIdFromHost } from "./project.ts";
import { localWorkspace } from "./login.ts";
import { ensureOwner, openWorkspace } from "./store.ts";
import { GITHUB_APP_USAGE } from "./usages.ts";
import { settingsPath } from "../shared/settings_path.ts";
import { isatty } from "node:tty";
import { terminal } from "./tty.ts";
export { GITHUB_APP_USAGE };

function usage(message: string): number {
  process.stderr.write(`fleetd: ${message}\n\nusage:\n${GITHUB_APP_USAGE}`);
  return 2;
}

export async function githubAppCommand(argv: string[]): Promise<number> {
  const v = parse(argv, { options: { org: "str", name: "str", port: "str" }, positionals: true });
  if (v instanceof ArgError) return usage(v.message);
  const home = resolveHome();
  const verb = v.positionals[0];
  if ((verb === "create" || verb === "remove") && isLiveHubHome(home)) {
    eprintln(`fleetd: ${liveHubRefusal(`github-app ${verb}`)}`);
    return 1;
  }
  let db: HubDb;
  try {
    db = openWorkspace(home);
  } catch (error) {
    eprintln(`fleetd: ${(error as Error).message}`);
    return 1;
  }
  const hub = new Hub({ home, listen: { host: "127.0.0.1", port: 4790 } }, db, systemClock);
  const apps = githubApps(hub);
  try {
    switch (v.positionals[0]) {
      case undefined:
        show(apps);
        return 0;
      case "create": {
        const org = v.str("org");
        if (org !== undefined && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(org)) {
          return usage("--org takes an organization's login, as in github.com/<login>");
        }
        const rawPort = v.str("port");
        const port = rawPort === undefined ? 0 : /^\+?[0-9]+$/.test(rawPort) && Number(rawPort) <= 65535 ? Number(rawPort) : NaN;
        if (Number.isNaN(port)) return usage("--port takes a port number");
        const name = v.str("name");
        const out = await oneTrip(apps, home, {
          interactive: process.stdin.isTTY === true,
          say: println,
          ...(org === undefined ? {} : { org }),
          ...(name === undefined ? {} : { name }),
          port,
        });
        if (!out.ok) {
          eprintln(out.skipped === true ? "GitHub: not connected." : `fleetd: ${out.line}`);
          return out.skipped === true ? 0 : 1;
        }
        println(`✓ GitHub: connected as ${out.login}, ${out.repos === 1 ? "1 repository" : `${String(out.repos)} repositories`}.`);
        return 0;
      }
      case "test":
        return await test(apps);
      case "remove":
        return await remove(apps);
      default:
        return usage(`unknown github-app command '${v.positionals[0]}'`);
    }
  } catch (error) {
    eprintln(`fleetd: ${(error as Error).message}`);
    return 1;
  } finally {
    db.conn.close();
  }
}

const installLink = (app: GithubApp) => `https://github.com/apps/${app.slug}/installations/new`;

function describe(app: GithubApp) {
  println(`${app.name} (${app.settingsUrl}), owned by ${app.owner}`);
  const installations = app.installations ?? [];
  if (installations.length === 0) println(`  not installed yet: ${installLink(app)}`);
  for (const i of installations) {
    const reach = i.allRepositories ? `all ${i.repositoryCount} repositories` : `${i.repositoryCount} chosen repositories`;
    println(`  installed on ${i.account}: ${reach}`);
  }
  if (app.lastTest) println(`  last test ${app.lastTest.at}: ${app.lastTest.said}`);
}

function show(apps: GithubApps) {
  const app = apps.get();
  if (app) describe(app);
  else {
    println(
      `GitHub isn't connected: \`fleetd github-app create\`, or ${settingsPath("Connections")} in the app.\nUntil then the workspace's gh uses this machine's own login.`,
    );
  }
}

async function test(apps: GithubApps): Promise<number> {
  const app = await apps.test();
  if (!app) throw new Error("this workspace has no GitHub App yet: `fleetd github-app create`");
  describe(app);
  return app.lastTest?.ok === true ? 0 : 1;
}

async function remove(apps: GithubApps): Promise<number> {
  const app = await apps.remove();
  if (!app) throw new Error("this workspace has no GitHub App");
  println(`Forgot ${app.name}. GitHub keeps it until you delete it there: ${app.settingsUrl}/advanced`);
  return 0;
}

/** How a trip from the terminal ended: connected as `login`, with the commit author now in setup.json; or one line. */
export type OneTrip =
  | { ok: true; login: string; identity: GitIdentity; repos: number }
  | { ok: false; line: string; skipped?: true };

/** What a trip from the terminal is told. */
export type OneTripOptions = {
  /** A person at the terminal: Enter skips the wait. */
  interactive: boolean;
  /** One line to the person. */
  say: (line: string) => void;
  org?: string;
  name?: string;
  /** The loopback port; 0 (or absent) picks one. */
  port?: number;
  /** Opens `url` in a browser; false when there is none to open (headless). Absent: the system's. */
  open?: (url: string) => boolean;
  waitMs?: number;
};

/**
 * Connect GitHub in one trip from the terminal (`fleetd init`, right after the workspace is up, and `fleetd github-app
 * create`): the workspace's App made, installed on the repositories the person picks, and the workspace's owner signed
 * in to it. On the way it writes the commit author into `home`'s setup.json from the account, as the hub does when an
 * admin connects in the app (hub/github_app/author.ts): only over one that was derived, never one set with
 * `--git-identity`. `identity` is the author setup.json holds after it.
 */
export async function githubOneTrip(home: string, opts: OneTripOptions): Promise<OneTrip> {
  if (isLiveHubHome(home)) return { ok: false, line: liveHubRefusal("github-app create") };
  let db: HubDb;
  try {
    db = openWorkspace(home);
  } catch (error) {
    return { ok: false, line: (error as Error).message };
  }
  try {
    return await oneTrip(githubApps(cliHub(home, db)), home, opts);
  } catch (error) {
    return { ok: false, line: (error as Error).message };
  } finally {
    db.conn.close();
  }
}

/**
 * The commit author of the GitHub account the workspace's owner connected, `id+login@users.noreply.github.com`;
 * undefined where there is no workspace yet or no account connected. What `fleetd init` reads first.
 */
export function linkedIdentity(home: string): GitIdentity | undefined {
  if (!localWorkspace(home)) return undefined;
  let db: HubDb | undefined;
  try {
    db = openWorkspace(home);
    const owner = ownerOf(db);
    const acct = owner === undefined ? undefined : account(githubApps(cliHub(home, db)), owner);
    return acct === undefined || acct.lapsed === true ? undefined : noreplyIdentity(acct);
  } catch {
    return undefined;
  } finally {
    db?.conn.close();
  }
}

/** The repositories the workspace's App is installed on, most recently pushed first: none without an App. */
export async function appRepos(home: string): Promise<{ repo: string; pushedAt?: string }[]> {
  if (!localWorkspace(home)) return [];
  const db = openWorkspace(home);
  try {
    const listed = await githubApps(cliHub(home, db)).repoList();
    return (listed?.repos ?? []).map((r) => ({ repo: r.repo, ...(r.pushedAt === undefined ? {} : { pushedAt: r.pushedAt }) }));
  } finally {
    db.conn.close();
  }
}

const cliHub = (home: string, db: HubDb) => new Hub({ home, listen: { host: "127.0.0.1", port: 4790 } }, db, systemClock);

/** The workspace's owner, without making one: undefined on a workspace with none. */
function ownerOf(db: HubDb): PersonId | undefined {
  const row = db.conn
    .query<{ person_id: string }, []>("SELECT person_id FROM people WHERE role = 'owner' AND removed_ms IS NULL ORDER BY created_ms, rowid LIMIT 1")
    .get();
  return row === null ? undefined : (row.person_id as PersonId);
}

/** Whether this machine has a screen a browser opens on. */
const hasDisplay = () =>
  process.platform === "darwin" || process.platform === "win32" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

const systemOpen = (url: string): boolean => {
  if (!hasDisplay()) return false;
  try {
    const opened = Bun.spawnSync([process.platform === "darwin" ? "open" : "xdg-open", url], { stdout: "ignore", stderr: "ignore" });
    return opened.exitCode === 0;
  } catch {
    return false;
  }
};

/**
 * Resolves once the person presses Enter at the terminal; `stop` stops listening. Read by a child at the terminal's own
 * fd (tty.ts's terminal()), never through process.stdin: Bun's stream reader registers /dev/tty with kqueue, which macOS
 * refuses (EINVAL), and `curl … | sh` hands init `</dev/tty`. Without a terminal it never resolves.
 */
function enterPressed(): { pressed: Promise<void>; stop: () => void } {
  const fd = terminal();
  if (!isatty(fd)) return { pressed: new Promise<void>(() => {}), stop: () => {} };
  let reader: ReturnType<typeof Bun.spawn> | undefined;
  let pressed: Promise<void>;
  try {
    const child = Bun.spawn(["/bin/sh", "-c", "IFS= read -r line"], { stdin: fd, stdout: "ignore", stderr: "ignore" });
    reader = child;
    pressed = child.exited.then((code) => (code === 0 ? undefined : new Promise<void>(() => {})));
  } catch {
    pressed = new Promise<void>(() => {});
  }
  return { pressed, stop: () => reader?.kill("SIGKILL") };
}

async function oneTrip(apps: GithubApps, home: string, opts: OneTripOptions): Promise<OneTrip> {
  const db = apps.hub.db;
  const owner = ensureOwner(db).personId;
  let setup;
  try {
    setup = readSetup(home);
  } catch {}
  const hubUrl = setup?.url ?? "http://127.0.0.1:4790";
  const localId = setup ? Object.entries(setup.machines).find(([, m]) => m.local)?.[0] : undefined;
  const name = [...(opts.name ?? `fleetd on ${localId ?? machineIdFromHost(localHostName())}`)].slice(0, 34).join("");
  const authorizeUrl = `${apps.endpoints().web}/login/oauth/authorize`;
  const me = account(apps, owner);
  const made = apps.get();
  const start = tripStart(
    { ...(made === undefined ? {} : { app: made }), authorizeUrl, ...(me === undefined ? {} : { me }) },
    { name, ...(opts.org === undefined ? {} : { organization: opts.org }) },
  );
  const connected = async (login: string, userId: number): Promise<OneTrip> => {
    adoptAuthor(home, { login, userId });
    const app = (await apps.test().catch(() => undefined)) ?? apps.get();
    const repos = (app?.installations ?? []).reduce((n, i) => n + i.repositoryCount, 0);
    let identity: GitIdentity | undefined;
    try {
      identity = readSetup(home)?.gitIdentity;
    } catch {}
    return { ok: true, login, identity: identity ?? noreplyIdentity({ login, userId }), repos };
  };
  if (start === "done" && me !== undefined) return connected(me.login, me.userId);
  if (start === "done") return { ok: false, line: "GitHub didn't say who signed in." };

  let finish: (end: TripEnd) => void = () => {};
  const over = new Promise<TripEnd>((resolve) => (finish = resolve));
  const calls: TripCalls = {
    manifest: async (input) => {
      try {
        // A name given with --name is the person's own: GitHub's form says if it is taken.
        const free = opts.name !== undefined ? input.name : await apps.freeName(input.name);
        return {
          ok: true,
          postTo: newAppPage(apps.endpoints().web, input.organization),
          manifest: JSON.stringify(manifest(free, hubUrl, input.redirect, input.callback)),
        };
      } catch (error) {
        return { ok: false, message: (error as Error).message };
      }
    },
    create: async (code) => {
      try {
        const app: GithubApp = await apps.create(code);
        return { ok: true, app, installUrl: `${app.htmlUrl}/installations/new` };
      } catch (error) {
        return { ok: false, message: (error as Error).message };
      }
    },
    connect: async (code, verifier, redirectUri) => {
      try {
        return { ok: true, me: await connect(apps, owner, code, verifier, redirectUri) };
      } catch (error) {
        return { ok: false, message: (error as Error).message };
      }
    },
  };
  let server: ReturnType<typeof Bun.serve>;
  const route: { handle?: (method: string, url: URL) => Promise<TripReply> } = {};
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: opts.port ?? 0,
      async fetch(req) {
        if (route.handle === undefined) return new Response(null, { status: 404 });
        const reply = await route.handle(req.method, new URL(req.url));
        if ("redirect" in reply) return new Response(null, { status: 302, headers: { location: reply.redirect, "cache-control": "no-store" } });
        return new Response(reply.html, { status: reply.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      },
    });
  } catch (error) {
    return { ok: false, line: `fleetd can't listen on 127.0.0.1:${String(opts.port ?? 0)}: ${(error as Error).message}` };
  }
  let enter: ReturnType<typeof enterPressed> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    enter = opts.interactive ? enterPressed() : undefined;
    const trip = await githubTrip({ base: `http://127.0.0.1:${String(server.port)}`, start, calls, done: (e) => finish(e) });
    if (!("handle" in trip)) return { ok: false, line: trip.kind === "ok" ? "" : trip.line };
    route.handle = trip.handle;
    const opened = (opts.open ?? systemOpen)(trip.url);
    const skip = opts.interactive ? " (Enter skips)" : "";
    if (opened) opts.say(`Connecting GitHub in your browser…${skip}`);
    else {
      opts.say(`Connect GitHub: open ${trip.url} in a browser on this machine${skip}`);
      if (process.env.SSH_CONNECTION) opts.say(`  From your own computer, forward it first: ssh -L ${String(server.port)}:127.0.0.1:${String(server.port)} <this machine>`);
    }
    timer = setTimeout(() => trip.end({ kind: "timeout", line: TRIP_LINES.timeout }), opts.waitMs ?? TRIP_MS);
    const skipped = Symbol("skipped");
    const end = await Promise.race([over, ...(enter ? [enter.pressed.then(() => skipped)] : [])]);
    if (end === skipped) {
      trip.end({ kind: "cancelled", line: TRIP_LINES.cancelled });
      return { ok: false, line: "GitHub skipped: connect it in the app.", skipped: true };
    }
    const e = end as TripEnd;
    if (e.kind !== "ok") return { ok: false, line: e.line };
    return await connected(e.me.login, e.me.userId);
  } finally {
    clearTimeout(timer);
    enter?.stop();
    // The last page is sent before the server goes.
    await Bun.sleep(200);
    server.stop(true);
  }
}
