// The hub's own calls to GitCafe and Origin: each host's client (src/hosts) over a transport that signs every call
// with a token of the workspace's own app (index.ts `ownToken`), and the one place that tells the merge train and the
// orders' tokens that a host is connected or no longer is.
//
// The transport tries a read again when the host can't be reached or answers 5xx or 429, and any call once more with
// a new token when the host says the token has ended (a 401 did nothing). A mutation is never sent twice otherwise:
// an answer that didn't come says nothing of whether it was done.
import type { HostAppRule, HostAppTrainRule } from "../../shared/contracts.ts";
import { tokenHostOf } from "../../shared/git_login.ts";
import type { HostCall } from "../../hosts/call.ts";
import { gitcafe } from "../../hosts/gitcafe.ts";
import { Api, type CafeCall } from "../../hosts/gitcafe/api.ts";
import { rules as cafeRules } from "../../hosts/gitcafe/rules.ts";
import { origin } from "../../hosts/origin.ts";
import { originApi } from "../../hosts/origin_api.ts";
import { blocking } from "../../hosts/origin_checks.ts";
import type { Hub } from "../api/hub.ts";
import { hostTokens } from "../host_tokens/index.ts";
import { rerequests } from "../train/connect.ts";
import { GhError, type HostApi } from "../train/host_types.ts";
import { trainArea } from "../train/index.ts";
import { TRAIN_CONTEXT } from "../train/text.ts";
import { type AppHost, type HostApps, HostAppError, hostApps, KITS } from "./index.ts";
import { APP_HOSTS, hostName } from "./rules.ts";

/** How often a read is tried, and how long it waits before the second try; each wait is twice the one before. */
const READ_TRIES = 3;
const READ_WAIT_MS = 500;

/** The transport of the hub's own calls to `host`. */
export function transport(apps: HostApps, host: AppHost): HostCall {
  const kit = KITS[host];
  const name = hostName(host);
  return async (method, path, body) => {
    const repo = kit.repoOf(path);
    let renewed = false;
    for (let tries = 1; ; tries++) {
      let answer: { status: number; body: unknown };
      try {
        const token = repo === undefined ? await apps.accountToken(host) : await apps.ownToken(host, repo);
        if (!token) throw new GhError("missing", `fleetd isn't connected to ${name}`);
        answer = await apps.send(host, method, path, body === undefined ? { bearer: token.token } : { bearer: token.token, body });
        if (answer.status === 401 && !renewed) {
          renewed = true;
          apps.dropToken(host, token);
          tries--;
          continue;
        }
      } catch (error) {
        if (error instanceof GhError) throw error;
        const why = error instanceof Error ? error.message : String(error);
        // Only "can't be reached" is worth another try, and only for a read.
        if (method === "GET" && tries < READ_TRIES && error instanceof HostAppError && why.includes("can't be reached")) {
          await apps.sleep(READ_WAIT_MS * 2 ** (tries - 1));
          continue;
        }
        throw GhError.failed(why);
      }
      if (method === "GET" && tries < READ_TRIES && (answer.status >= 500 || answer.status === 429)) {
        await apps.sleep(READ_WAIT_MS * 2 ** (tries - 1));
        continue;
      }
      return answer;
    }
  };
}

type Clients = Partial<Record<AppHost, HostApi>>;
const made = new WeakMap<Hub, Clients>();

/** The client of `host` for the installation connected now; undefined while there is none. */
function client(hub: Hub, host: AppHost): HostApi | undefined {
  const apps = hostApps(hub);
  const row = apps.connected(host);
  if (!row) return undefined;
  const call = transport(apps, host);
  if (host === "gitcafe") {
    const cafe: CafeCall = call;
    if (row.facts.actorId !== undefined) cafe.installation = { appId: row.appId, id: row.installationId, actorId: row.facts.actorId };
    return gitcafe(cafe);
  }
  return origin(Object.assign(call, { appId: row.appId, rerequests: rerequests(trainArea(hub).train) }));
}

/**
 * The connected hosts' own clients, to spread beside GitHub's where something only reads (`hostApi({ github,
 * ...appHosts(hub) }, repo)`). The merge train has its own, wrapped with its rules (`wire`).
 */
export function appHosts(hub: Hub): { readonly gitcafe?: HostApi; readonly origin?: HostApi } {
  return made.get(hub) ?? {};
}

/**
 * Sets the source of the orders' tokens and gives the train each connected host's client, now and after each connect
 * and disconnect: while a host has none, its pull requests wait in line and nothing is handed to agents.
 */
export function wire(hub: Hub): void {
  const apps = hostApps(hub);
  hostTokens(hub).source = (ask) => apps.tokenFor(ask);
  const set = (host: AppHost) => {
    const clients: Clients = { ...made.get(hub) };
    const c = client(hub, host);
    if (c) clients[host] = c;
    else delete clients[host];
    made.set(hub, clients);
    trainArea(hub).train.connect(host, c);
  };
  apps.onChange = set;
  for (const host of APP_HOSTS) set(host);
}

export type Rules = { repo: string; branch: string; blocking: HostAppRule[]; trainRule: HostAppTrainRule; said?: string };

/**
 * What on `branch` stands between fleetd and a merge, for the screens: Origin's pull request settings that hold every
 * pull request (the train refuses for them, one by one, later), and whether the branch requires the check fleetd/train
 * from this app, without which a pull request can be merged around the train.
 */
export async function rules(hub: Hub, repo: string, branch?: string): Promise<Rules> {
  const host = tokenHostOf(repo);
  if (!host) throw new HostAppError(`${repo} isn't a repo on GitCafe or Origin`, "invalid");
  const name = hostName(host);
  const apps = hostApps(hub);
  const row = apps.connected(host);
  const own = appHosts(hub)[host] ?? client(hub, host);
  if (!row || !own) throw new HostAppError(`This workspace isn't connected to ${name}.`, "not_found");
  const on = branch ?? (await own.defaultBranch(repo));
  let found: { rule: string; ruleset: string }[] = [];
  let train: boolean;
  if (host === "origin") {
    const read = await blocking(originApi(transport(apps, host)), repo, on, row.appId);
    found = read.blocking;
    train = read.train;
  } else {
    // Required of anyone, or of this app: one pinned to another app is never met by fleetd's own.
    const by = (await cafeRules(new Api(transport(apps, host)), repo, on)).required.get(TRAIN_CONTEXT);
    train = by !== undefined && (by.has(undefined) || by.has(row.appId));
  }
  const held: HostAppRule[] = found.map((f) => ({
    ...f,
    said: `${name}'s ${f.rule} in the ruleset ${f.ruleset} holds every pull request into ${on}: turn it off on ${name}.`,
  }));
  const lines = held.map((h) => h.said);
  if (!train) {
    lines.push(`Nothing on ${on} requires the check ${TRAIN_CONTEXT} from fleetd's app, so a pull request can be merged around the merge train: require it on ${name}.`);
  }
  const out: Rules = { repo, branch: on, blocking: held, trainRule: train ? "required" : "missing" };
  if (lines.length > 0) out.said = lines.join(" ");
  return out;
}
