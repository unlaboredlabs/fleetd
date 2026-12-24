// A self-hosted workspace's own app on GitCafe and on Origin (contracts `host_app_*`), the twin of its GitHub App
// (../github_app). The admin makes the app on the host by hand with what `guide` says, makes its key pair on their own
// machine, and pastes the private key through the sealed field: it is kept in the `host_apps` row sealed to the hub's
// own box key (`<hub home>/node-box-key.pem`), opened only to sign, and nothing returns or logs it. The installation
// id comes from the host's return after the install, and counts only once the app's own key has read it at the host.
//
// From then on this is where every token of that host comes from. `tokenFor` is the source of the orders' tokens
// (../host_tokens): one installation token limited to the repos and scopes asked for, never to none of either. The
// hub's own calls (clients.ts) use one token over the repos it knows there, shared by all of them, so a busy
// workspace stays far under GitCafe's 120 tokens an hour. Repos are named to a host by its own ids, which only its
// list of the installation's repos gives: that one read is made with a token that names no repo and can only read.
//
// Disconnecting is kept in the row until the host's own read no longer shows the installation, so it goes on after a
// restart (`continueDisconnects`, every minute): the source answers nothing at once, tokens handed to orders are taken
// out of each machine, the trains of that host wait, Origin's installation is deleted (which ends its tokens) and
// GitCafe's tokens are revoked one by one. GitCafe has no call that uninstalls, so its row stays, saying "still
// installed", until the admin has uninstalled the app there. Only a key the host no longer takes ends it without that
// read, once no token made before can still work, and only in answer to an admin's own disconnect, which says that the
// app may still be installed: the minute's check and a Test keep the row, its line and its link. Each host's addresses and
// field names are in its own file (gitcafe.ts, origin.ts); nothing here names one.
import type { KeyObject } from "node:crypto";
import type { HostApp, HostAppDisconnect, HostAppRefused, HostAppRepo } from "../../shared/contracts.ts";
import { HOSTS, ownerOf, repoOfKey } from "../../shared/git_host.ts";
import { hostOfToken, tokenHostOf } from "../../shared/git_login.ts";
import { openSealed, publicKeyOf, seal } from "../../shared/sealed_box.ts";
import type { Hub } from "../api/hub.ts";
import { boxKey } from "../auth/box_key.ts";
import { cut, kept } from "../host_tokens/index.ts";
import { type HostToken, scrubbed, Shared, type TokenAsk } from "../host_tokens/rules.ts";
import { isoMs, parseMs } from "../store/time.ts";
import { GITCAFE } from "./gitcafe.ts";
import { ORIGIN } from "./origin.ts";
import {
  APP_HOSTS,
  type AppFacts,
  type AppHost,
  type AppRow,
  Budget,
  type DirRepo,
  type Endpoints,
  type Grant,
  grant,
  type GuideAsk,
  hostName,
  installedLine,
  type Installation,
  type Kit,
  leftLine,
  missingOf,
  ON_GITHUB,
  SHUT_WAIT,
  shutLeftLine,
  shutLine,
  testSaid,
  unreadLine,
} from "./rules.ts";
import { KeyError } from "./sign.ts";

export { APP_HOSTS, type AppHost, type AppRow, type Endpoints, ON_GITHUB } from "./rules.ts";

export const KITS: Record<AppHost, Kit> = { gitcafe: GITCAFE, origin: ORIGIN };

/** Each call to a host. */
const TIMEOUT_MS = 30_000;
/** How long the installation's repos are believed before they are listed again. */
const DIRECTORY_MS = 5 * 60_000;
/** A repo the list lacks is looked for again no sooner than this after the last read. */
const DIRECTORY_RETRY_MS = 30_000;
/** The repos read of one installation: 20 pages. */
const DIRECTORY_PAGES = 20;
/**
 * How long before its end one of the hub's own tokens is no longer used: each of its calls is over within the timeout
 * above, so it needs no more, and a token used for nearly its whole life is half as many mints an hour.
 */
const OWN_MARGIN_MS = 2 * 60_000;
/** How many repos' mirror state is read at once, and for how many repos of one list. */
const MIRROR_READS = 8;
const MIRROR_MOST = 200;
/** What a mint that finished after a disconnect fails with: its token was ended, not kept. */
const CUT = "the workspace was disconnected meanwhile";

/** Thrown with a line a person can act on; its message is what the tools say. Never holds a key or a token. */
export class HostAppError extends Error {
  constructor(
    message: string,
    readonly kind: "failed" | "not_found" | "invalid" = "failed",
  ) {
    super(message);
  }
}
const fail = (message: string, kind?: HostAppError["kind"]): never => {
  throw new HostAppError(message, kind);
};

/**
 * A host's own words for a refusal, with anything shaped like a JWT or a token taken out, and cut short. GitCafe
 * answers application/problem+json (`detail` the reason, `title` its kind), Origin `message` or `error`.
 */
function said(status: number, body: unknown): string {
  const b = (body ?? {}) as Record<string, unknown>;
  const text = [b.detail, b.title, b.message, b.error].find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";
  const clean = scrubbed(text.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "…")).replace(/[\r\n]+/g, " ");
  return clean === "" ? `HTTP ${status}` : `HTTP ${status}: ${[...clean].slice(0, 200).join("")}`;
}

// --- the `host_apps` rows ---

type DbRow = { host: string; app_id: string; installation_id: string | null; account: string | null; data: string };

function rowOf(r: DbRow): AppRow | undefined {
  let facts: AppFacts;
  try {
    facts = JSON.parse(r.data) as AppFacts;
  } catch {
    return undefined;
  }
  if (!APP_HOSTS.includes(r.host as AppHost)) return undefined;
  const out: AppRow = { host: r.host as AppHost, appId: r.app_id, facts };
  if (r.installation_id !== null) out.installationId = r.installation_id;
  if (r.account !== null) out.account = r.account;
  return out;
}

const COLUMNS = "host, app_id, installation_id, account, data";

export const appStore = {
  all(hub: Hub): AppRow[] {
    return hub.db.conn
      .query<DbRow, []>(`SELECT ${COLUMNS} FROM host_apps ORDER BY host`)
      .all()
      .flatMap((r) => rowOf(r) ?? []);
  },
  sealedKey(hub: Hub, host: AppHost): Uint8Array | undefined {
    const r = hub.db.conn.query<{ sealed_key: Uint8Array }, [string]>("SELECT sealed_key FROM host_apps WHERE host = ?").get(host);
    return r ? new Uint8Array(r.sealed_key) : undefined;
  },
  put(hub: Hub, row: AppRow, sealed: Uint8Array): void {
    hub.db.conn
      .query(
        `INSERT INTO host_apps (host, app_id, installation_id, account, data, sealed_key) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (host) DO UPDATE SET app_id = excluded.app_id, installation_id = excluded.installation_id,
             account = excluded.account, data = excluded.data, sealed_key = excluded.sealed_key`,
      )
      .run(row.host, row.appId, row.installationId ?? null, row.account ?? null, JSON.stringify(row.facts), sealed);
  },
  /** Updates what is kept of the same app; false when it is gone or another took its place meanwhile. */
  update(hub: Hub, row: AppRow): boolean {
    const changed = hub.db.conn
      .query("UPDATE host_apps SET installation_id = ?, account = ?, data = ? WHERE host = ? AND app_id = ?")
      .run(row.installationId ?? null, row.account ?? null, JSON.stringify(row.facts), row.host, row.appId);
    return changed.changes > 0;
  },
  remove(hub: Hub, host: AppHost): void {
    hub.db.conn.query("DELETE FROM host_apps WHERE host = ?").run(host);
  },
};

/** What the hub holds of one host while it runs: nothing here outlives it. */
type Live = {
  /** Moves on at each disconnect and each change of installation: a mint begun before it is ended, never kept. */
  epoch: number;
  /** The app's key, opened once per sealed copy. */
  key?: { of: string; key: KeyObject };
  budget: Budget;
  /** Every token made and not yet ended, to when it ends: what a disconnect revokes where the host revokes one by one. */
  minted: Map<string, number>;
  /** Until when a token made before this hub started may still work: it isn't in `minted`, so nothing can revoke it. */
  unknownUntil: number;
  /** The installation's repos by lowercase name, and when they were read. */
  directory?: { readMs: number; repos: Map<string, DirRepo> };
  reading?: Promise<Map<string, DirRepo>>;
  /** The token the repos are listed with. */
  directoryToken?: HostToken;
  /** The hub's own tokens, one per set of repos. */
  own: Shared;
  /** Which repos only mirror GitHub, where each repo's own read says it, by the host's id. */
  mirrors: Map<string, boolean>;
};

export type SendOptions = { bearer?: string; body?: unknown };
export type Answer = { status: number; body: unknown };

/** What a read of the installation with the app's own key came to. */
type InstallRead = { kind: "ok"; installation: Installation } | { kind: "gone" } | { kind: "refused"; status: 401 | 403; why: string; shut: boolean };

export type DisconnectResult = { app?: HostApp; done: boolean; machinesHolding: string[]; said: string; uninstallUrl?: string };

/** The workspace's apps on GitCafe and Origin: `hostApps(hub)`. */
export class HostApps {
  private readonly eps: Record<AppHost, Endpoints> = { gitcafe: GITCAFE.endpoints, origin: ORIGIN.endpoints };
  private readonly live: Record<AppHost, Live>;
  private rows: Map<AppHost, AppRow> | undefined;
  /** One disconnect step per host at a time: the tool's and the loop's never run together. */
  /** The step running for each host, and whether an admin's own disconnect began it (`asked`). */
  private readonly disconnecting = new Map<AppHost, { asked: boolean; step: Promise<DisconnectResult> }>();
  /** Told after each change of whether a host is connected, and to which installation (clients.ts). */
  onChange: ((host: AppHost) => void) | undefined;
  /** Between the tries of a read. Shorter in tests. */
  sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms);

  constructor(readonly hub: Hub) {
    const fresh = (kit: Kit): Live => ({ epoch: 0, budget: new Budget(kit.mintsAnHour), minted: new Map(), unknownUntil: this.unknownUntil(kit.host), own: new Shared(), mirrors: new Map() });
    this.live = { gitcafe: fresh(GITCAFE), origin: fresh(ORIGIN) };
  }

  /**
   * Until when a token made before this start may still work. None is asked for once a disconnect is saved, and a request
   * already under way then is over within its timeout: from there a token's life runs, however often the hub restarts.
   */
  private unknownUntil(host: AppHost): number {
    const row = this.get(host);
    if (!row) return 0;
    const cutMs = row.facts.state === "disconnecting" ? parseMs(row.facts.disconnectAt ?? "") : undefined;
    return (cutMs === undefined ? this.nowMs() : cutMs + TIMEOUT_MS) + HOSTS[host].tokenMs;
  }

  /** Points every call to `host` at other addresses: a stand-in in tests. */
  setEndpoints(host: AppHost, ep: Endpoints): void {
    this.eps[host] = ep;
  }

  endpoints(host: AppHost): Endpoints {
    return this.eps[host];
  }

  nowMs(): number {
    return this.hub.clock.now();
  }

  // --- what is kept ---

  private all(): Map<AppHost, AppRow> {
    this.rows ??= new Map(appStore.all(this.hub).map((r) => [r.host, r]));
    return this.rows;
  }

  get(host: AppHost): AppRow | undefined {
    return this.all().get(host);
  }

  /** The app while tokens are made for it: connected to an installation, and not being disconnected. */
  connected(host: AppHost): (AppRow & { installationId: string; account: string }) | undefined {
    const row = this.get(host);
    return row && row.facts.state === "connected" && row.installationId !== undefined && row.account !== undefined
      ? (row as AppRow & { installationId: string; account: string })
      : undefined;
  }

  private save(row: AppRow): void {
    if (!appStore.update(this.hub, row)) fail(`the workspace's ${hostName(row.host)} app changed meanwhile: read it again`);
    this.rows = undefined;
  }

  private forget(host: AppHost): void {
    appStore.remove(this.hub, host);
    this.rows = undefined;
    this.live[host].key = undefined;
  }

  /** Each app as the tools show it: no key and no token. */
  list(): HostApp[] {
    return [...this.all().values()].map((r) => this.view(r));
  }

  view(row: AppRow): HostApp {
    const kit = KITS[row.host];
    const ep = this.eps[row.host];
    const f = row.facts;
    const out: HostApp = { host: row.host, name: hostName(row.host), appId: row.appId, state: f.state, createdAt: f.createdAt };
    if (row.installationId !== undefined) out.installationId = row.installationId;
    if (row.account !== undefined) out.account = row.account;
    if (f.keyId !== undefined) out.keyId = f.keyId;
    if (f.slug !== undefined) out.slug = f.slug;
    if (f.redirect !== undefined) out.redirect = f.redirect;
    if (f.lastTest !== undefined) out.lastTest = f.lastTest;
    if (f.missing !== undefined && f.missing.length > 0) out.missing = f.missing;
    if (row.account !== undefined && row.installationId !== undefined) out.uninstallUrl = kit.uninstallUrl(ep, row.account);
    if (f.state === "disconnecting") {
      out.disconnect = this.left(row);
    } else {
      const install = kit.installUrl(ep, { appId: row.appId, ...(f.slug === undefined ? {} : { slug: f.slug }), ...(f.redirect === undefined ? {} : { redirect: f.redirect }) });
      if (install !== undefined) out.installUrl = install;
    }
    return out;
  }

  /** Machines whose node is offline and still holds a token of `host` handed to an order. */
  private holding(host: AppHost): string[] {
    return [...new Set(kept(this.hub).filter((k) => k.host === host).map((k) => k.checkout.machineId))].sort();
  }

  private left(row: AppRow): HostAppDisconnect {
    const still = row.facts.stillInstalled !== false;
    const machines = this.holding(row.host);
    return { startedAt: row.facts.disconnectAt ?? row.facts.createdAt, stillInstalled: still, machinesHolding: machines, said: row.facts.shut ? shutLeftLine(row.host, machines) : leftLine(row.host, machines, still) };
  }

  guide(host: AppHost, ask: GuideAsk) {
    return { host, ...KITS[host].guide(this.eps[host], ask) };
  }

  // --- the key ---

  private boxKey(): Uint8Array {
    try {
      return boxKey(this.hub);
    } catch (error) {
      console.error("workspace box key:", error);
      return fail("the workspace can't read its box key: check the workspace's home directory");
    }
  }

  /** What a client sealed to the hub's box key (base64), or undefined when it wasn't sealed to it. */
  opened(sealed: string): string | undefined {
    const plain = openSealed(this.boxKey(), new Uint8Array(Buffer.from(sealed, "base64")));
    return plain ? new TextDecoder().decode(plain) : undefined;
  }

  /** The app's private key, opened from its row: only ever to sign. */
  private keyOf(host: AppHost): KeyObject {
    const name = hostName(host);
    const sealed = appStore.sealedKey(this.hub, host) ?? fail(`This workspace has no ${name} app.`, "not_found");
    const of = Buffer.from(sealed).toString("base64");
    const held = this.live[host].key;
    if (held && held.of === of) return held.key;
    const plain = openSealed(this.boxKey(), sealed);
    if (!plain) return fail(`the ${name} app's key can't be opened with the workspace's box key: paste the key again`);
    let key: KeyObject;
    try {
      key = KITS[host].key(new TextDecoder().decode(plain));
    } catch {
      return fail(`the ${name} app's key can't be read: paste the key again`);
    }
    this.live[host].key = { of, key };
    return key;
  }

  // --- calls ---

  /** One call to `host`: its status and its answer (JSON, or text where it isn't). Throws only when it can't be reached. */
  async send(host: AppHost, method: string, path: string, opts: SendOptions = {}): Promise<Answer> {
    const headers: Record<string, string> = { accept: "application/json", "user-agent": "fleetd" };
    if (opts.bearer !== undefined) headers.authorization = `Bearer ${opts.bearer}`;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const sent = opts.body === undefined ? {} : { body: JSON.stringify(opts.body) };
    let answer: Response;
    try {
      answer = await fetch(`${this.eps[host].api}${path}`, { method, headers, ...sent, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      return fail(`${hostName(host)} can't be reached: ${scrubbed((error as Error).message ?? String(error))}`);
    }
    const text = await answer.text().catch(() => "");
    if ((answer.headers.get("content-type") ?? "").includes("json")) {
      try {
        return { status: answer.status, body: JSON.parse(text) as unknown };
      } catch {
        return { status: answer.status, body: null };
      }
    }
    return { status: answer.status, body: text === "" ? null : text };
  }

  /** One call signed as the app itself. */
  private asApp(row: { host: AppHost; appId: string; facts: { keyId?: string } }, method: string, path: string): Promise<Answer> {
    const kit = KITS[row.host];
    const url = `${this.eps[row.host].api}${path}`;
    const ids = { appId: row.appId, ...(row.facts.keyId === undefined ? {} : { keyId: row.facts.keyId }) };
    let assertion: string;
    try {
      assertion = kit.jwt(this.keyOf(row.host), ids, url, Math.floor(this.nowMs() / 1000), false);
    } catch (error) {
      if (error instanceof HostAppError) throw error;
      return fail(error instanceof KeyError ? error.message : `the ${hostName(row.host)} app's key couldn't sign`);
    }
    return this.send(row.host, method, path, { bearer: assertion });
  }

  private refusedKey(host: AppHost, status: number, body: unknown): string {
    const name = hostName(host);
    const installed = KITS[host].shut?.(status, body) ? "that the app is installed there with every permission fleetd asks for, " : "";
    const check = KITS[host].ids.keyId ? "the app ID, the Key ID, and that the public key registered there is the pair of the private key pasted here" : "the app ID, and that the public key registered there is the pair of the private key pasted here";
    return `${name} refused the app's key (${said(status, body)}): check ${installed}${check}.`;
  }

  /** The installation `id` as the app's own key reads it at the host. */
  private async readInstallation(row: AppRow, id: string): Promise<InstallRead> {
    const kit = KITS[row.host];
    const name = hostName(row.host);
    const got = await this.asApp(row, "GET", kit.installationPath(id));
    if (got.status === 404) return { kind: "gone" };
    if (got.status === 401 || got.status === 403) return { kind: "refused", status: got.status, why: this.refusedKey(row.host, got.status, got.body), shut: kit.shut?.(got.status, got.body) ?? false };
    if (got.status !== 200) return fail(`${name} didn't answer for the installation (${said(got.status, got.body)})`);
    let installation: Installation;
    try {
      installation = kit.installation(got.body);
    } catch (error) {
      return fail((error as Error).message);
    }
    return installation.gone ? { kind: "gone" } : { kind: "ok", installation };
  }

  // --- the admin's steps ---

  /**
   * Keeps the app's ids and its private key, sealed. Where the host has a read only the app's own key can make
   * (Origin), the key is proven first; elsewhere it is proven by the read of the installation.
   */
  async keySet(host: AppHost, input: { appId: string; keyId?: string; slug?: string; redirect?: string; pem: string }): Promise<HostApp> {
    const kit = KITS[host];
    const name = hostName(host);
    const now = this.get(host);
    if (now && now.facts.state !== "setup") {
      return fail(
        now.facts.state === "connected"
          ? `This workspace is connected to ${name} with app ${now.appId}: disconnect it before another key is saved.`
          : `This workspace is still disconnecting from ${name}: finish that first.`,
      );
    }
    if (!kit.ids.app.test(input.appId)) return fail(`appId: that isn't a ${name} app's id`, "invalid");
    if (kit.ids.keyId) {
      if (input.keyId === undefined || !kit.ids.keyId.test(input.keyId)) return fail(`keyId: ${name} needs the Key ID the public key was registered under`, "invalid");
    }
    if (input.slug !== undefined && !(kit.ids.slug?.test(input.slug) ?? false)) return fail(`slug: that isn't a ${name} app's slug`, "invalid");
    let key: KeyObject;
    try {
      key = kit.key(input.pem);
    } catch (error) {
      return fail(error instanceof KeyError ? error.message : "that key can't be read", "invalid");
    }
    const facts: AppFacts = { state: "setup", createdAt: isoMs(this.nowMs()) };
    if (kit.ids.keyId && input.keyId !== undefined) facts.keyId = input.keyId;
    if (kit.ids.slug && input.slug !== undefined) facts.slug = input.slug;
    if (input.redirect !== undefined) facts.redirect = input.redirect;
    const row: AppRow = { host, appId: input.appId, facts };
    const sealed = seal(publicKeyOf(this.boxKey()), new TextEncoder().encode(input.pem));
    if (kit.appPath !== undefined && kit.appId !== undefined) {
      // Signed with the key just pasted, before anything is kept.
      const ids = { appId: row.appId };
      const got = await this.send(host, "GET", kit.appPath, { bearer: kit.jwt(key, ids, `${this.eps[host].api}${kit.appPath}`, Math.floor(this.nowMs() / 1000), false) });
      if (got.status === 401 || got.status === 403 || got.status === 404) return fail(this.refusedKey(host, got.status, got.body));
      if (got.status !== 200) return fail(`${name} didn't answer for the app (${said(got.status, got.body)})`);
      let id: string;
      try {
        id = kit.appId(got.body);
      } catch (error) {
        return fail((error as Error).message);
      }
      if (id !== row.appId) return fail(`${name} says that key is another app's: check the app ID.`);
      facts.lastTest = testSaid(true, `${name} takes the app's key. Install the app there next.`, this.nowMs());
    }
    appStore.put(this.hub, row, sealed);
    this.rows = undefined;
    this.live[host].key = undefined;
    return this.view(row);
  }

  /**
   * Connects the installation `id`, from the host's return after the install: only once the app's own key has read it
   * there, so an id of another app's installation, or one made up, is refused.
   */
  async install(host: AppHost, id: string): Promise<HostApp> {
    const kit = KITS[host];
    const name = hostName(host);
    const row = this.get(host) ?? fail(`This workspace has no ${name} app yet: save its key first.`, "not_found");
    if (row.facts.state === "disconnecting") return fail(`This workspace is still disconnecting from ${name}: finish that first.`);
    if (!kit.ids.installation.test(id)) return fail(`installationId: that isn't a ${name} installation's id`, "invalid");
    const foreign = `${name} shows installation ${id} to no key of this app, so it isn't this app's: install the app from its own page and use the id ${name} returns with.`;
    const read = await this.readInstallation(row, id);
    if (read.kind === "refused") return fail(read.why);
    if (read.kind === "gone") return fail(foreign);
    const inst = read.installation;
    if (inst.id !== id || inst.appId !== row.appId) return fail(foreign);
    const before = this.connected(host);
    const moved = before !== undefined && (before.installationId !== inst.id || before.account.toLowerCase() !== inst.account.toLowerCase());
    if (moved) await this.endTokens(host);
    const next: AppRow = { host, appId: row.appId, installationId: inst.id, account: inst.account, facts: { ...row.facts, state: "connected" } };
    if (inst.actorId !== undefined) next.facts.actorId = inst.actorId;
    else delete next.facts.actorId;
    next.facts.missing = missingOf(kit.scopes.app, inst.scopes);
    delete next.facts.disconnectAt;
    delete next.facts.stillInstalled;
    delete next.facts.shut;
    this.save(next);
    if (moved || before === undefined) this.changed(host);
    return this.test(host);
  }

  /** Reads the installation with the app's own key and lists its repos with a token of its own; `lastTest` says it. */
  async test(host: AppHost): Promise<HostApp> {
    const kit = KITS[host];
    const name = hostName(host);
    const row = this.get(host) ?? fail(`This workspace has no ${name} app.`, "not_found");
    if (row.facts.state === "disconnecting") {
      // What the step itself says when it ended: "gone" only after the host's own read, never for a key it refused.
      const step = await this.continueDisconnect(host);
      return step.app ?? fail(step.said, "not_found");
    }
    let ok = false;
    let line: string;
    const facts: AppFacts = { ...row.facts };
    try {
      if (row.facts.state === "setup" || row.installationId === undefined) {
        if (kit.appPath !== undefined) {
          const got = await this.asApp(row, "GET", kit.appPath);
          ok = got.status === 200;
          line = ok ? `${name} takes the app's key. Install the app there next.` : this.refusedKey(host, got.status, got.body);
        } else {
          line = `The key is kept. Install the app on ${name}, then connect the installation it returns with: the key is proven then.`;
        }
      } else {
        const read = await this.readInstallation(row, row.installationId);
        if (read.kind === "refused") line = read.why;
        else if (read.kind === "gone") line = `fleetd's app is no longer installed on ${row.account ?? "the account"} at ${name}: install it again, or disconnect.`;
        else if (read.installation.appId !== row.appId) line = `${name} says that installation is another app's.`;
        else {
          facts.missing = missingOf(kit.scopes.app, read.installation.scopes);
          if (read.installation.actorId !== undefined) facts.actorId = read.installation.actorId;
          if (read.installation.held !== undefined) line = read.installation.held;
          else {
            const repos = await this.directory(host, true);
            ok = true;
            line = installedLine(host, row.account ?? read.installation.account, repos.size, facts.missing);
          }
        }
      }
    } catch (error) {
      ok = false;
      line = scrubbed((error as Error).message ?? String(error));
    }
    facts.lastTest = testSaid(ok, line, this.nowMs());
    // The app may have been disconnected while the host was asked: what it says then is nobody's.
    const now = this.get(host);
    if (!now || now.appId !== row.appId || now.facts.state !== row.facts.state || now.installationId !== row.installationId) return this.view(now ?? fail(`This workspace has no ${name} app.`, "not_found"));
    const next: AppRow = { ...now, facts: { ...now.facts, lastTest: facts.lastTest } };
    if (facts.missing !== undefined) next.facts.missing = facts.missing;
    if (facts.actorId !== undefined) next.facts.actorId = facts.actorId;
    this.save(next);
    return this.view(next);
  }

  private changed(host: AppHost): void {
    try {
      this.onChange?.(host);
    } catch (error) {
      console.warn(`git hosts: the ${hostName(host)} client not changed: ${scrubbed(String(error))}`);
    }
  }

  // --- tokens ---

  /**
   * One installation token of `host` with exactly `reach`. Never called with an empty list of scopes, nor of repos
   * but for the read of the repo list (`grant` and `directoryToken` are its only callers).
   */
  private async mintToken(host: AppHost, reach: Grant): Promise<HostToken> {
    const kit = KITS[host];
    const name = hostName(host);
    const live = this.live[host];
    const row = this.connected(host) ?? fail(`fleetd isn't connected to ${name}`);
    const epoch = live.epoch;
    const wait = live.budget.waitUntil(this.nowMs());
    if (wait !== undefined) {
      return fail(`${name} makes ${kit.mintsAnHour} tokens an hour for one installation and the workspace has had them: the next can be made at ${isoMs(wait)}`);
    }
    const path = kit.mintPath(row.installationId);
    const ids = { appId: row.appId, ...(row.facts.keyId === undefined ? {} : { keyId: row.facts.keyId }) };
    let request: { bearer?: string; body: unknown };
    try {
      request = kit.mintRequest(kit.jwt(this.keyOf(host), ids, `${this.eps[host].api}${path}`, Math.floor(this.nowMs() / 1000), true), reach);
    } catch (error) {
      if (error instanceof HostAppError) throw error;
      return fail(error instanceof KeyError ? error.message : `the ${name} app's key couldn't sign`);
    }
    live.budget.spend(this.nowMs());
    const got = await this.send(host, "POST", path, request);
    if (got.status !== kit.mintStatus) {
      // Origin answers for an app that was uninstalled as it does for a wrong key: reading the installation tells them apart.
      const gone = got.status === 404 || (got.status === 401 && (await this.readInstallation(row, row.installationId)).kind === "gone");
      if (!gone && (got.status === 401 || got.status === 403)) return fail(this.refusedKey(host, got.status, got.body));
      if (gone) return fail(`fleetd's app is no longer installed on ${row.account} at ${name}`);
      if (got.status === 429) return fail(`${name} makes no more tokens for this installation for now: it tries again soon`);
      // Never the answer itself: a host that made a token and said so oddly would put it in a log.
      return fail(`${name} made no token (${got.status === 200 || got.status === 201 ? `HTTP ${got.status}` : said(got.status, got.body)})`);
    }
    let token: HostToken;
    try {
      token = kit.minted(got.body, { installationId: row.installationId, grant: reach });
    } catch (error) {
      return fail(scrubbed((error as Error).message));
    }
    if (hostOfToken(token.token) !== host) return fail(`${name} gave something that isn't one of its installation tokens`);
    const nowMs = this.nowMs();
    for (const [t, ends] of live.minted) if (ends <= nowMs) live.minted.delete(t);
    live.minted.set(token.token, token.expiresMs);
    if (live.epoch !== epoch) {
      await this.revoke(host, token.token);
      return fail(CUT);
    }
    return token;
  }

  /** Ends one token at the host, where it revokes them one by one; one it didn't end stays in `minted`, to try again. */
  private async revoke(host: AppHost, token: string): Promise<void> {
    const end = KITS[host].end;
    if (end.kind !== "revoke") return;
    try {
      const got = await this.send(host, "DELETE", end.path, { bearer: token });
      if (got.status === 204 || got.status === 200 || got.status === 401) this.live[host].minted.delete(token);
    } catch {}
  }

  /** Whether a token made before may still work at the host: one not revoked, or not known to this hub, and not yet ended. */
  private outstanding(host: AppHost): boolean {
    const live = this.live[host];
    const nowMs = this.nowMs();
    return live.unknownUntil > nowMs || [...live.minted.values()].some((ends) => ends > nowMs);
  }

  /** Forgets every token in hand and ends each at the host where it can be: nothing made before is used again. */
  private async endTokens(host: AppHost): Promise<void> {
    const live = this.live[host];
    live.epoch++;
    live.own.clear();
    live.directoryToken = undefined;
    live.directory = undefined;
    live.reading = undefined;
    live.mirrors.clear();
    const nowMs = this.nowMs();
    const mine = [...live.minted].filter(([, ends]) => ends > nowMs).map(([t]) => t);
    await Promise.all(mine.map((t) => this.revoke(host, t)));
  }

  /**
   * The source of the orders' tokens and of the hub's own (../host_tokens `TokenSource`): one token for exactly the
   * repos and scopes asked. Undefined while the workspace isn't connected to the repos' account, so nothing is handed
   * and what was handed is taken back. An empty list of either is refused before any call to the host.
   */
  async tokenFor(ask: TokenAsk): Promise<HostToken | undefined> {
    const kit = KITS[ask.host];
    // Before any call: the names stand in for the ids, which only the host's list gives.
    grant(kit, ask.repos, ask.scopes);
    const row = this.connected(ask.host);
    if (!row) return undefined;
    const account = row.account.toLowerCase();
    if (ask.repos.some((r) => tokenHostOf(r) !== ask.host || ownerOf(r).toLowerCase() !== account)) return undefined;
    const ids = await this.repoIds(ask.host, ask.repos);
    return this.mintToken(ask.host, { ...grant(kit, ids, ask.scopes), repos: [...ask.repos] });
  }

  /** The token the installation's repos are listed with: every repo of it, and nothing but reading. */
  private async directoryToken(host: AppHost): Promise<HostToken> {
    const live = this.live[host];
    const held = live.directoryToken;
    if (held && held.expiresMs - this.nowMs() > OWN_MARGIN_MS) return held;
    const epoch = live.epoch;
    const scopes = [...KITS[host].scopes.directory];
    if (scopes.length === 0) return fail(`the list of ${hostName(host)}'s repos names no scope`);
    const token = await this.mintToken(host, { scopes });
    if (live.epoch === epoch) live.directoryToken = token;
    return token;
  }

  /** A read with the directory's token, made again once with a new one where the host says the token has ended. */
  private async readAll(host: AppHost, path: string): Promise<Answer> {
    for (let tries = 0; ; tries++) {
      const token = await this.directoryToken(host);
      const got = await this.send(host, "GET", path, { bearer: token.token });
      if (got.status !== 401 || tries > 0) return got;
      if (this.live[host].directoryToken === token) this.live[host].directoryToken = undefined;
    }
  }

  /** The repos the installation reaches, by lowercase name; read again when `fresh` or older than a few minutes. */
  async directory(host: AppHost, fresh = false): Promise<Map<string, DirRepo>> {
    const live = this.live[host];
    const held = live.directory;
    if (held && !fresh && this.nowMs() - held.readMs < DIRECTORY_MS) return held.repos;
    if (live.reading) return live.reading;
    const kit = KITS[host];
    const name = hostName(host);
    const row = this.connected(host) ?? fail(`fleetd isn't connected to ${name}`);
    const epoch = live.epoch;
    const reading = (async () => {
      const repos = new Map<string, DirRepo>();
      let after: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < DIRECTORY_PAGES; page++) {
        const got = await this.readAll(host, kit.listPath(row.account, after));
        if (got.status !== 200) return fail(`${name} didn't list the installation's repos (${said(got.status, got.body)})`);
        let listed: { repos: DirRepo[]; next?: string };
        try {
          listed = kit.listed(got.body);
        } catch (error) {
          return fail((error as Error).message);
        }
        for (const r of listed.repos) if (ownerOf(r.repo).toLowerCase() === row.account.toLowerCase()) repos.set(r.repo.toLowerCase(), r);
        if (listed.next === undefined || seen.has(listed.next)) break;
        seen.add(listed.next);
        after = listed.next;
      }
      if (live.epoch === epoch) live.directory = { readMs: this.nowMs(), repos };
      return repos;
    })();
    live.reading = reading;
    try {
      return await reading;
    } finally {
      if (live.reading === reading) live.reading = undefined;
    }
  }

  /** The host's own ids of `repos`, each of which the installation must reach. */
  private async repoIds(host: AppHost, repos: readonly string[]): Promise<string[]> {
    const name = hostName(host);
    let dir = await this.directory(host);
    const lacks = () => repos.find((r) => !dir.has(r.toLowerCase()));
    if (lacks() !== undefined && this.nowMs() - (this.live[host].directory?.readMs ?? 0) >= DIRECTORY_RETRY_MS) dir = await this.directory(host, true);
    const none = lacks();
    if (none !== undefined) return fail(`fleetd's app on ${name} doesn't reach ${none}: add the repo to its installation on ${name}`);
    return repos.map((r) => dir.get(r.toLowerCase())!.id);
  }

  /** The repos of the connected account the hub has among its bots', as the installation was last seen to reach them. */
  private known(host: AppHost, account: string): string[] {
    const prefix = `${HOSTS[host].key}/${account}/`.toLowerCase();
    const dir = this.live[host].directory?.repos;
    if (!dir) return [];
    let keys: string[];
    try {
      keys = this.hub.db.conn
        .query<{ repo_key: string }, []>("SELECT DISTINCT repo_key FROM repos WHERE repo_key IS NOT NULL")
        .all()
        .map((r) => r.repo_key);
    } catch {
      return [];
    }
    return keys.flatMap((k) => (k.toLowerCase().startsWith(prefix) && dir.has(k.toLowerCase()) ? (repoOfKey(k) ?? []) : []));
  }

  /**
   * The hub's own token for its calls about `repo`: one over every repo of that account the hub's bots have, so all
   * of them share it; over `repo` alone while it is none of theirs yet (a repo being added).
   */
  async ownToken(host: AppHost, repo: string): Promise<HostToken | undefined> {
    const row = this.connected(host);
    if (!row) return undefined;
    const kit = KITS[host];
    const lower = repo.toLowerCase();
    const all = [...new Map([repo, ...this.known(host, row.account)].map((r) => [r.toLowerCase(), r])).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const at = all.findIndex(([k]) => k === lower);
    const from = Math.floor(at / kit.maxRepos) * kit.maxRepos;
    const repos = all.slice(from, from + kit.maxRepos).map(([, r]) => r);
    return this.live[host].own.get((ask) => this.tokenFor(ask), { host, repos, scopes: kit.scopes.hub }, () => this.nowMs(), OWN_MARGIN_MS);
  }

  /** The token for a call about no repo (who the app is, the list of repos). */
  async accountToken(host: AppHost): Promise<HostToken | undefined> {
    return this.connected(host) ? this.directoryToken(host) : undefined;
  }

  /** Forgets a token the host refused as ended, so the next call mints. */
  dropToken(host: AppHost, token: HostToken): void {
    const live = this.live[host];
    if (live.directoryToken?.token === token.token) live.directoryToken = undefined;
    else live.own.clear();
    live.minted.delete(token.token);
  }

  // --- repos to add ---

  /** Whether `repo` only mirrors a GitHub repo; undefined when the host didn't say. */
  private async mirrors(host: AppHost, repo: DirRepo): Promise<boolean | undefined> {
    if (repo.mirror !== undefined) return repo.mirror;
    const kit = KITS[host];
    if (!kit.mirrorPath || !kit.mirrored) return false;
    const held = this.live[host].mirrors.get(repo.id);
    if (held !== undefined) return held;
    try {
      const got = await this.readAll(host, kit.mirrorPath(repo.repo));
      if (got.status !== 200) return undefined;
      const mirror = kit.mirrored(got.body);
      this.live[host].mirrors.set(repo.id, mirror);
      return mirror;
    } catch {
      return undefined;
    }
  }

  private static shown(r: DirRepo): HostAppRepo {
    const out: HostAppRepo = { repo: r.repo, url: r.url, private: r.private };
    if (r.description !== undefined) out.description = [...r.description].slice(0, 2000).join("");
    if (r.pushedAt !== undefined) out.pushedAt = r.pushedAt;
    return out;
  }

  /** The repos to add from `host`, and those the installation reaches that can't be: mirrors of GitHub. */
  async repos(host: AppHost): Promise<{ repos: HostAppRepo[]; refused: HostAppRefused[]; problem?: string }> {
    const name = hostName(host);
    if (!this.connected(host)) return { repos: [], refused: [], problem: `This workspace isn't connected to ${name}.` };
    let dir: DirRepo[];
    try {
      dir = [...(await this.directory(host, this.nowMs() - (this.live[host].directory?.readMs ?? 0) >= DIRECTORY_RETRY_MS)).values()];
    } catch (error) {
      return { repos: [], refused: [], problem: scrubbed((error as Error).message ?? String(error)) };
    }
    dir.sort((a, b) => (a.repo.toLowerCase() < b.repo.toLowerCase() ? -1 : 1));
    const mirror = new Map<string, boolean | undefined>();
    const asked = dir.slice(0, MIRROR_MOST);
    for (let i = 0; i < asked.length; i += MIRROR_READS) {
      await Promise.all(asked.slice(i, i + MIRROR_READS).map(async (r) => mirror.set(r.id, await this.mirrors(host, r))));
    }
    const repos: HostAppRepo[] = [];
    const refused: HostAppRefused[] = [];
    // One the host didn't answer for stays in the list: `repoCheck` asks again when it is added, and refuses then.
    for (const r of dir) {
      if (mirror.get(r.id) === true) refused.push({ repo: r.repo, why: ON_GITHUB });
      else repos.push(HostApps.shown(r));
    }
    return { repos, refused };
  }

  /** `repo` as one to add, or why not: not reached by the installation, or only a mirror of a GitHub repo. */
  async repoCheck(repo: string): Promise<HostAppRepo> {
    const host = tokenHostOf(repo) ?? fail(`${repo} isn't a repo on GitCafe or Origin`, "invalid");
    const name = hostName(host);
    const row = this.connected(host) ?? fail(`This workspace isn't connected to ${name}.`, "not_found");
    if (ownerOf(repo).toLowerCase() !== row.account.toLowerCase()) {
      return fail(`fleetd's app is installed on ${row.account} at ${name}, and ${repo} is another account's.`, "invalid");
    }
    await this.repoIds(host, [repo]);
    const found = (await this.directory(host)).get(repo.toLowerCase())!;
    const mirror = await this.mirrors(host, found);
    if (mirror === true) return fail(ON_GITHUB, "invalid");
    if (mirror === undefined) return fail(`${name} didn't say whether ${repo} mirrors a GitHub repo: try again.`);
    return HostApps.shown(found);
  }

  // --- disconnecting ---

  /**
   * Cuts the workspace's access to `host`, and says what is left. Kept in the row until the host's own read no longer
   * shows the installation, so `continueDisconnects` goes on with it after a restart.
   */
  async disconnect(host: AppHost): Promise<DisconnectResult> {
    const name = hostName(host);
    const row = this.get(host) ?? fail(`This workspace has no ${name} app.`, "not_found");
    if (row.facts.state === "setup" || row.installationId === undefined) {
      // Never installed through here: there is nothing at the host to end.
      await this.endTokens(host);
      this.forget(host);
      this.changed(host);
      return { done: true, machinesHolding: [], said: `The workspace has forgotten its ${name} app and its key.` };
    }
    if (row.facts.state !== "disconnecting") {
      // From here on the source answers nothing: no token is made, and those handed out are taken back.
      this.save({ ...row, facts: { ...row.facts, state: "disconnecting", disconnectAt: isoMs(this.nowMs()), stillInstalled: true } });
      this.changed(host);
    }
    return this.continueDisconnect(host, true);
  }

  /** The next step of each disconnect begun and not finished: at start, and every minute. */
  async continueDisconnects(): Promise<void> {
    for (const host of APP_HOSTS) {
      if (this.get(host)?.facts.state !== "disconnecting") continue;
      try {
        await this.continueDisconnect(host);
      } catch (error) {
        console.warn(`git hosts: disconnecting from ${hostName(host)}: ${scrubbed((error as Error).message ?? String(error))}`);
      }
    }
  }

  /**
   * One step at a time for a host. `asked` is an admin's own disconnect, the only one that may end on a refused key:
   * it waits out a step of the minute's check instead of taking that step's answer for its own.
   */
  private async continueDisconnect(host: AppHost, asked = false): Promise<DisconnectResult> {
    for (let running = this.disconnecting.get(host); running !== undefined; running = this.disconnecting.get(host)) {
      if (running.asked || !asked) return running.step;
      await running.step.catch(() => undefined);
    }
    const step = this.disconnectStep(host, asked).finally(() => {
      if (this.disconnecting.get(host)?.step === step) this.disconnecting.delete(host);
    });
    this.disconnecting.set(host, { asked, step });
    return step;
  }

  /** Every step again, each of which is safe to repeat: after a restart nothing says which were done. */
  private async disconnectStep(host: AppHost, asked: boolean): Promise<DisconnectResult> {
    const kit = KITS[host];
    const name = hostName(host);
    const gone = (): DisconnectResult => {
      const machines = this.holding(host);
      return { done: true, machinesHolding: machines, said: leftLine(host, machines, false) };
    };
    const row = this.get(host);
    if (!row || row.facts.state !== "disconnecting" || row.installationId === undefined) return gone();
    // 1. Tokens handed to orders leave each machine; an offline one keeps its own until it returns (it ends by itself).
    await cut(this.hub, host).catch((error) => console.warn(`git hosts: the orders' ${name} tokens not all taken back: ${scrubbed(String(error))}`));
    // 2. What the hub holds itself, ended at the host where it ends them one by one.
    await this.endTokens(host);
    // 3. The installation itself, where the app can delete it: that ends every token it ever made.
    let unreachable: string | undefined;
    let read: InstallRead | undefined;
    try {
      if (kit.end.kind === "delete") {
        const got = await this.asApp(row, "DELETE", kit.end.path(row.installationId));
        // A 401 is the key's own refusal, which the read below names; a 403 can be the hub's address refused, and passes.
        if (![200, 202, 204, 404, 401].includes(got.status)) unreachable = `${name} didn't delete the installation (${said(got.status, got.body)})`;
      }
      // 4. The host's own word on whether it is still there.
      read = await this.readInstallation(row, row.installationId);
    } catch (error) {
      unreachable = scrubbed((error as Error).message ?? String(error));
    }
    const started = parseMs(row.facts.disconnectAt ?? "") ?? this.nowMs();
    if (read?.kind === "gone") {
      this.forget(host);
      this.changed(host);
      return gone();
    }
    // A key the host no longer takes (a 401, never a 403, which can pass) reads nothing and deletes nothing, now or
    // later: once every token made before has ended by itself, the workspace has no access left and nothing more to
    // try, so it forgets the app. Whether the host still shows it installed, it never learnt: the answer says so, with
    // the page where an admin sees and uninstalls it. Only an admin's own disconnect gets that answer, so only it ends
    // here: the minute's check and a Test would forget the row with no one reading the line, and keep it instead.
    // The same for the one answer that is alike for such a key and for an app uninstalled (`Kit.shut`): a key can be
    // retired with its tokens still good, so it ends here once none can still work, which is at once where each was revoked.
    const shut = read?.kind === "refused" && read.shut;
    const spent = shut ? !this.outstanding(host) : read?.kind === "refused" && read.status === 401 && this.nowMs() - started >= HOSTS[host].tokenMs;
    if (asked && spent) {
      const machines = this.holding(host);
      const out: DisconnectResult = { done: true, machinesHolding: machines, said: shut ? shutLine(host, machines) : unreadLine(host, machines) };
      if (row.account !== undefined) out.uninstallUrl = kit.uninstallUrl(this.eps[host], row.account);
      this.forget(host);
      this.changed(host);
      return out;
    }
    const now = this.get(host);
    if (!now || now.facts.state !== "disconnecting") return gone();
    if (read !== undefined && (now.facts.stillInstalled !== true || (now.facts.shut ?? false) !== shut)) this.save({ ...now, facts: { ...now.facts, stillInstalled: true, shut } });
    const app = this.view(this.get(host) ?? now);
    const left = app.disconnect!;
    const why = unreachable ?? (shut ? (this.outstanding(host) ? SHUT_WAIT : undefined) : read?.kind === "refused" ? read.why : undefined);
    const out: DisconnectResult = { app, done: false, machinesHolding: left.machinesHolding, said: why === undefined ? left.said : `${left.said} ${why}` };
    if (app.uninstallUrl !== undefined) out.uninstallUrl = app.uninstallUrl;
    return out;
  }
}

export const hostApps = (hub: Hub): HostApps => hub.area("host_apps", (h) => new HostApps(h));
