// A team's installation after it is bound: what the host itself says of it now, and its end.
//
// Only fleetd's own read of the host, with fleetd's own key, changes a binding (`refresh`): a webhook, a mint the host
// refused and the team's tick each only make that read due. It says the installation is there (its account, what the
// host holds it for and what it wasn't given are kept), or gone: then every token made for the team on that host is
// cut, taken out of the machines, and the binding goes. A host that didn't answer, or refused fleetd's key, changes
// nothing: one key serves every team, so a broken or revoked one must not disconnect them all. GitCafe answers alike
// for an installation gone and for a key it doesn't take; `look` says how the two are told apart.
//
// Disconnecting (`disconnect`, an owner's or admin's own) cuts first and asks after: from the row's change on, no
// token is made or found for the team on that host (./tokens.ts reads the row), so its trains there wait as for any
// host that isn't connected, and what was handed out is ended: the orders' agents' tokens are taken out of their
// machines, the service's own are revoked where the host takes them back one by one (GitCafe), and the installation
// itself is deleted where fleetd's app may (Origin). The row stays, saying what is left to do on the host, until
// fleetd's own read no longer shows the installation; the team's tick goes on with every step, each safe to repeat,
// on whichever instance, so a restart in the middle loses nothing.
import { randomUUID } from "node:crypto";
import type { HostApp, HostAppDisconnectOutput } from "fleetd/contracts";
import { type AppHost, hostName, type Installation, installedLine, leftLine, missingOf, SHUT_WAIT, shutLine, testSaid, unreadLine } from "fleetd/hub/host_apps/rules";
import { scrubbed } from "fleetd/hub/host_tokens/rules";
import { isoMs } from "fleetd/hub/store/time";
import { ToolError } from "fleetd/shared/errors";
import { HOSTS } from "fleetd/shared/git_host";
import { acquireLease, keepingLease, releaseLease, type Service, type Tx } from "../area.ts";
import { endInstallation, HostError, type InstallRead, readInstallation } from "./app.ts";
import { type Deps, KITS } from "./deps.ts";
import { UNINSTALLED } from "./gitcafe_facts.ts";
import * as orders from "./order_tokens.ts";
import { type Bound, bound, unbind } from "./rows.ts";
import { cutAll, directory, endCut, forgetLive } from "./tokens.ts";

const STEP_LEASE_SECONDS = 60;
const STEP_WAIT_MS = 250;

/** The team's installation as the tools show it: no key and no token. `machines`: those still holding an order's token of the host. */
export function view(deps: Deps, b: Bound, machines: readonly string[]): HostApp {
  const out: HostApp = {
    host: b.host,
    name: hostName(b.host),
    appId: b.appId,
    state: b.state,
    createdAt: isoMs(b.boundMs),
    installationId: b.installationId,
    account: b.account,
    uninstallUrl: KITS[b.host].uninstallUrl(deps.endpoints[b.host], b.account),
  };
  const own = deps.apps[b.host]?.own;
  if (own) {
    const { installUrl, ...shows } = own.shows;
    Object.assign(out, shows, b.state === "connected" && installUrl !== undefined ? { installUrl } : {});
  }
  if (b.test) out.lastTest = { at: isoMs(b.test.atMs), ok: b.test.ok, said: b.test.said };
  if (b.missing !== undefined && b.missing.length > 0) out.missing = b.missing;
  if (b.state === "disconnecting") {
    const still = b.stillInstalled !== false;
    out.disconnect = { startedAt: isoMs(b.disconnectMs ?? b.boundMs), stillInstalled: still, machinesHolding: [...machines], said: leftLine(b.host, machines, still) };
  }
  return out;
}

/** The view of the team's installation on `host` as its rows stand. */
export const shown = async (deps: Deps, tx: Tx, host: AppHost): Promise<HostApp | undefined> => {
  const b = await bound(tx, host);
  return b && view(deps, b, b.state === "disconnecting" ? await orders.holding(tx, host) : []);
};

/** Runs `work` while no other step for the team's installation on `host` runs, on any instance. */
async function stepping<T>(deps: Deps, service: Service, team: string, host: AppHost, work: () => Promise<T>): Promise<T> {
  const name = `hosts.step:${host}`;
  const holder = randomUUID();
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  while (!(await service.db.transaction(team, (tx) => acquireLease(tx, name, holder, STEP_LEASE_SECONDS)))) await sleep(STEP_WAIT_MS);
  try {
    return await keepingLease(service, team, name, holder, STEP_LEASE_SECONDS, work);
  } finally {
    await service.db.transaction(team, (tx) => releaseLease(tx, name, holder)).catch(() => {});
  }
}

/**
 * What the host says of the installation. Where its answer is the same for one uninstalled and for a key it doesn't
 * take (GitCafe's `shut`), it is gone only when the host's own signed event said this installation was uninstalled, or
 * when the key has just read the app's own installation, never a team's, and this one is refused again after it. Otherwise it stays refused, which changes nothing. That read failing is logged, and thrown when the host
 * didn't answer it, so it is asked again.
 */
async function look(deps: Deps, service: Service, b: Bound): Promise<InstallRead> {
  const { host, installationId } = b;
  const got = await readInstallation(deps, service, host, installationId);
  if (got.kind !== "refused" || !got.shut) return got;
  if ((await service.db.sql`select 1 from host_deliveries where host = ${host} and installation_id = ${installationId} and event_type = ${UNINSTALLED} limit 1`).length > 0) return { kind: "gone" };
  const own = deps.apps[host]?.ownInstallation;
  if (own === undefined) return got;
  const unread = (why: string) => console.warn(`git hosts: fleetd's own installation on ${hostName(host)} wasn't read, so an uninstall there can't be told: ${scrubbed(why)}`);
  const ours = await readInstallation(deps, service, host, own).catch((error) => {
    unread(String((error as Error).message ?? error));
    throw error;
  });
  if (ours.kind !== "ok") {
    unread(ours.kind === "refused" ? ours.why : "it is gone");
    return got;
  }
  const again = await readInstallation(deps, service, host, installationId);
  return again.kind === "refused" && again.shut ? { kind: "gone" } : again;
}

/** The host's own word on the installation; undefined with why when it didn't answer. */
async function read(deps: Deps, service: Service, b: Bound): Promise<{ read?: InstallRead; why?: string }> {
  try {
    const got = await look(deps, service, b);
    return got.kind === "refused" ? { read: got, why: got.why } : { read: got };
  } catch (error) {
    return { why: scrubbed((error as Error).message ?? String(error)) };
  }
}

/**
 * The host says the installation is gone: the binding goes, and every token of the team's there is cut with it, in
 * one transaction, which takes the installation's row first as every other one does (./tokens.ts). The orders'
 * agents' tokens then leave their machines (now, and at the tick for one offline).
 */
async function gone(deps: Deps, service: Service, team: string, b: Bound): Promise<string[]> {
  await service.db.transaction(team, async (tx) => {
    await unbind(tx, b.host, b.installationId);
    await cutAll(tx, b.host, service.clock.now());
  });
  forgetLive(service, team, b);
  const machines = await orders.cut(deps, service, team, b.host).catch(() => undefined);
  await endCut(deps, service, team, b.host).catch(() => undefined);
  return machines ?? (await service.db.transaction(team, (tx) => orders.holding(tx, b.host)));
}

/** What the host says of a connected installation, kept. Only where the row is still that installation's. */
async function keep(service: Service, team: string, b: Bound, i: Installation): Promise<void> {
  const missing = missingOf(KITS[b.host].scopes.app, i.scopes);
  await service.db.transaction(
    team,
    (tx) => tx`update host_installations set account = ${i.account}, actor_id = ${i.actorId ?? null}, held = ${i.held ?? null}, missing = ${JSON.stringify(missing)}::text::jsonb
      where host = ${b.host} and installation_id = ${b.installationId}`,
  );
  if (i.account !== b.account || (i.held ?? undefined) !== b.held) forgetLive(service, team, b);
}

/**
 * The host said the installation changed, and it is still there. A change may have ended its tokens at the host
 * (GitCafe ends them all when the installation's repos change), so none made before is used again. One transaction,
 * which takes the installation's row first, as a mint does to count and to record itself (./tokens.ts) and an order's
 * hand-over to record itself (./order_tokens.ts `hand`): it counts the change, cuts every token of the team's on the
 * host as a disconnect does (the one a mint under way has yet to record too, which that mint then asks for again),
 * and has every order's record due. So whatever was under way on whichever instance, nothing made or handed before
 * the change is found good after it. Then the list of the installation's repos is read anew (./tokens.ts `live`, by
 * the count) and every order's agents get a new token now rather than at the team's next minute.
 */
async function changed(deps: Deps, service: Service, team: string, b: Bound): Promise<void> {
  await service.db.transaction(team, async (tx) => {
    const now = service.clock.now();
    await tx`update host_installations set changes = changes + 1 where host = ${b.host} and installation_id = ${b.installationId}`;
    await cutAll(tx, b.host, now);
    await orders.due(tx, b.host, now);
  });
  forgetLive(service, team, b);
  await orders.renew(deps, service, team);
}

/**
 * Asks the host what the team's installation on `host` is now, and keeps its answer: there, or gone (cut and
 * unbound). An installation of another app by that id is gone for fleetd. Nothing changes when the host refused
 * fleetd's key, or didn't answer: that throws, so its job asks again. One on its way out takes its next step instead.
 */
export async function refresh(deps: Deps, service: Service, team: string, host: AppHost): Promise<void> {
  if (!deps.apps[host]) return;
  await stepping(deps, service, team, host, async () => {
    const b = await service.db.transaction(team, (tx) => bound(tx, host));
    if (!b) return;
    if (b.state === "disconnecting") {
      await step(deps, service, team, b);
      return;
    }
    const got = await read(deps, service, b);
    if (got.read?.kind === "gone" || (got.read?.kind === "ok" && got.read.installation.appId !== b.appId)) await gone(deps, service, team, b);
    else if (got.read?.kind === "ok") {
      await keep(service, team, b, got.read.installation);
      await changed(deps, service, team, b);
    }
    // No answer decides nothing, and is asked again: the job's failed try.
    else if (got.read === undefined) throw new HostError(got.why ?? `${hostName(host)} didn't answer`, true);
  });
}

/**
 * Every step of a disconnect again, each of which is safe to repeat: after a restart nothing says which were done. An
 * app the workspace made itself is thrown away with the last of them. `asked`: an admin's own disconnect, the only
 * one that ends on such an app's key being refused for good, as only an admin reads the line that says so.
 */
async function step(deps: Deps, service: Service, team: string, b: Bound, asked = false): Promise<HostAppDisconnectOutput> {
  const host = b.host;
  const own = deps.apps[host]?.own;
  const name = hostName(host);
  forgetLive(service, team, b);
  // 1. Tokens handed to orders leave each machine; an offline one keeps its own until it returns (it ends by itself).
  await orders.cut(deps, service, team, host).catch((error) => console.warn(`git hosts: team ${team}: the orders' ${name} tokens not all taken back: ${scrubbed(String((error as Error).message ?? error))}`));
  // 2. What the service made itself, ended at the host where it ends them one by one.
  const live = await endCut(deps, service, team, host).catch(() => undefined);
  // 3. The installation itself, where fleetd's app can delete it: that ends every token it ever made.
  await endInstallation(deps, service, host, b.installationId);
  // 4. The host's own word on whether it is still there.
  const got = await read(deps, service, b);
  if (got.read?.kind === "gone" || (got.read?.kind === "ok" && got.read.installation.appId !== b.appId)) {
    const machines = await gone(deps, service, team, b);
    own?.forget();
    return { done: true, machinesHolding: machines, said: leftLine(host, machines, false) };
  }
  // A key the host no longer takes reads nothing and deletes nothing, now or later. With fleetd's own app that says
  // nothing of one team; an app of the workspace's own is over once no token it made can still work.
  if (asked && own && got.read?.kind === "refused") {
    const { shut, status } = got.read;
    if (shut ? live === 0 : status === 401 && service.clock.now() - (b.disconnectMs ?? b.boundMs) >= HOSTS[host].tokenMs) {
      const machines = await gone(deps, service, team, b);
      own.forget();
      return { done: true, machinesHolding: machines, said: shut ? shutLine(host, machines) : unreadLine(host, machines), uninstallUrl: KITS[host].uninstallUrl(deps.endpoints[host], b.account) };
    }
  }
  const app = await service.db.transaction(team, async (tx) => {
    if (got.read?.kind === "ok") await tx`update host_installations set still_installed = true where host = ${host} and installation_id = ${b.installationId} and state = 'disconnecting'`;
    return shown(deps, tx, host);
  });
  if (!app?.disconnect) {
    const machines = await service.db.transaction(team, (tx) => orders.holding(tx, host));
    return { done: true, machinesHolding: machines, said: leftLine(host, machines, false) };
  }
  const left = app.disconnect;
  const next = got.read?.kind === "refused" && got.read.shut ? (own ? ` ${live === 0 ? "Check again to finish." : SHUT_WAIT}` : " It finishes once fleetd can tell which.") : "";
  const out: HostAppDisconnectOutput = { app, done: false, machinesHolding: left.machinesHolding, said: got.why === undefined ? left.said : `${left.said} ${got.why.replace(/\.$/, "")}.${next}` };
  if (app.uninstallUrl !== undefined) out.uninstallUrl = app.uninstallUrl;
  return out;
}

/**
 * `host_app_disconnect`: cuts the team's access to `host` and says what is left. From the row's change on, no token
 * is made or found for the team there; what a mint under way made is ended and handed to nobody (./tokens.ts `keep`
 * waits on the row).
 */
export async function disconnect(deps: Deps, service: Service, team: string, host: AppHost, ensureTick: (tx: Tx) => Promise<void>): Promise<HostAppDisconnectOutput> {
  const name = hostName(host);
  if (!deps.apps[host]) throw new ToolError("not_found", `This workspace has no ${name} app.`);
  return stepping(deps, service, team, host, async () => {
    const b = await service.db.transaction(team, async (tx) => {
      const now = service.clock.now();
      // Waits for a mint that is recording its token, and then cuts that one too.
      const [row] = await tx<{ state: string }[]>`select state from host_installations where host = ${host} for update`;
      if (!row) return undefined;
      if (row.state !== "disconnecting") await tx`update host_installations set state = 'disconnecting', disconnect_ms = ${now}, still_installed = true where host = ${host}`;
      await cutAll(tx, host, now);
      await ensureTick(tx);
      return bound(tx, host);
    });
    const own = deps.apps[host]?.own;
    if (!b && own) {
      // Never installed through here: there is nothing at the host to end.
      own.forget();
      return { done: true, machinesHolding: [], said: `The workspace has forgotten its ${name} app and its key.` };
    }
    if (!b) throw new ToolError("not_found", `This workspace isn't connected to ${name}.`);
    return step(deps, service, team, b, true);
  });
}

/** The next step of each of the team's disconnects begun and not finished: the tick's, every minute. */
export async function continueDisconnects(deps: Deps, service: Service, team: string): Promise<void> {
  for (const host of Object.keys(deps.apps) as AppHost[]) {
    const b = await service.db.transaction(team, (tx) => bound(tx, host));
    if (b?.state !== "disconnecting") continue;
    await stepping(deps, service, team, host, async () => {
      const now = await service.db.transaction(team, (tx) => bound(tx, host));
      if (now?.state === "disconnecting") await step(deps, service, team, now);
    }).catch((error) => console.warn(`git hosts: team ${team}: disconnecting from ${hostName(host)}: ${scrubbed(String((error as Error).message ?? error))}`));
  }
}

/**
 * `host_app_test`: reads the installation with fleetd's own key and lists its repos with a token of its own; the
 * row's `lastTest` says how it went. A read that shows it gone unbinds it, as any read does.
 */
export async function test(deps: Deps, service: Service, team: string, host: AppHost): Promise<HostApp> {
  const name = hostName(host);
  const none = () => new ToolError("not_found", `This workspace isn't connected to ${name}.`);
  if (!deps.apps[host]) throw none();
  return stepping(deps, service, team, host, async () => {
    const b = await service.db.transaction(team, (tx) => bound(tx, host));
    const own = deps.apps[host]?.own;
    if (!b && own) return own.test();
    if (!b) throw none();
    if (b.state === "disconnecting") {
      const left = await step(deps, service, team, b);
      if (left.app) return left.app;
      throw new ToolError("not_found", left.said);
    }
    let ok = false;
    let line: string;
    let missing: string[] | undefined;
    try {
      const got = await look(deps, service, b);
      if (got.kind === "refused") line = got.why;
      else if (got.kind === "gone" || got.installation.appId !== b.appId) {
        await gone(deps, service, team, b);
        throw new ToolError("not_found", `fleetd's app is no longer installed on ${b.account} at ${name}, so the workspace is disconnected from it. Connect ${name} again to install it.`);
      } else {
        await keep(service, team, b, got.installation);
        missing = missingOf(KITS[host].scopes.app, got.installation.scopes);
        if (got.installation.held !== undefined) line = got.installation.held;
        else {
          const repos = await directory(deps, service, team, { ...b, account: got.installation.account }, true);
          ok = true;
          line = installedLine(host, got.installation.account, repos.size, missing);
        }
      }
    } catch (error) {
      if (error instanceof ToolError) throw error;
      ok = false;
      line = scrubbed((error as Error).message ?? String(error));
      if (!(error instanceof HostError)) console.warn(`git hosts: team ${team}: the ${name} test failed: ${line}`);
    }
    const said = testSaid(ok, line, service.clock.now());
    const app = await service.db.transaction(team, async (tx) => {
      // Only while it is still that installation: one disconnected meanwhile isn't written over.
      await tx`update host_installations set test_ms = ${service.clock.now()}, test_ok = ${said.ok}, test_said = ${said.said} where host = ${host} and installation_id = ${b.installationId}`;
      return shown(deps, tx, host);
    });
    if (!app) throw none();
    return app;
  });
}
