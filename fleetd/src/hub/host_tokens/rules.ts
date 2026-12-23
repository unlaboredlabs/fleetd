// An order's token on GitCafe or Origin, without the hub (index.ts hands it over; the cloud reuses this file): what is
// asked of whoever makes the tokens, what is refused before and after asking, how long before its end one is renewed,
// and the one token orders of the same reach share.
import { HOSTS, type HostFacts } from "../../shared/git_host.ts";
import { hostOfToken, LOGINS, tokenHostOf, type TokenHost } from "../../shared/git_login.ts";

/** What a token may reach: these repos (fleetd's names, `git.cafe/owner/name`) with these scopes, on `host` alone. */
export type TokenAsk = { host: TokenHost; repos: readonly string[]; scopes: readonly string[] };
export type HostToken = { token: string; expiresMs: number };
/**
 * Where tokens come from: the workspace's own app on the host (self-hosted) or fleetd's installs (the cloud). It mints
 * one installation token limited to exactly `ask`; undefined when the workspace isn't connected to the repos' account.
 */
export type TokenSource = (ask: TokenAsk) => Promise<HostToken | undefined>;

const facts = (host: TokenHost): HostFacts => HOSTS[host];

/** Any token of these hosts in `text`, cut to its kind: what an error or a log line may say of one. */
export const scrubbed = (text: string): string =>
  Object.values(LOGINS).reduce((t, l) => t.replaceAll(new RegExp(`${l.prefix}[A-Za-z0-9_.~+/=-]+`, "g"), `${l.prefix}…`), text);

/**
 * How long before its end a token of `host` is renewed: `today`, GitHub's margin for the same kind of token, but never
 * more than half the token's life there, so a 15-minute token is renewed with 7.5 minutes left and GitHub's keep theirs.
 */
export const marginMs = (host: keyof typeof HOSTS, today: number): number => Math.min(today, (HOSTS[host] as HostFacts).tokenMs / 2);

/**
 * One token from `source` for exactly `ask`. Refused before asking: an empty list of repos or scopes, which a host
 * reads as "everything the installation has" (Origin does), and a repo of another host. Refused after: anything that
 * isn't a token of that host, or one already ended. No refusal holds a token.
 */
export async function mint(source: TokenSource, ask: TokenAsk, now: number): Promise<HostToken | undefined> {
  const name = facts(ask.host).name;
  if (ask.repos.length === 0 || ask.repos.some((r) => r.trim() === "")) {
    throw new Error(`a ${name} token must name its repos: one with none named would reach every repo of the account`);
  }
  if (ask.scopes.length === 0 || ask.scopes.some((s) => s.trim() === "")) {
    throw new Error(`a ${name} token must name its scopes: one with none named would hold every permission of the account`);
  }
  const other = ask.repos.find((r) => tokenHostOf(r) !== ask.host);
  if (other !== undefined) throw new Error(`${other} is not a repo on ${name}: its token is for ${name} alone`);
  let got: HostToken | undefined;
  try {
    got = await source(ask);
  } catch (error) {
    throw new Error(scrubbed((error as Error).message ?? String(error)));
  }
  if (got === undefined) return undefined;
  if (hostOfToken(got.token) !== ask.host) throw new Error(`${name} gave something that isn't one of its installation tokens`);
  if (!(got.expiresMs > now)) throw new Error(`${name} gave a token that has already ended`);
  return { token: got.token, expiresMs: got.expiresMs };
}

/**
 * The tokens in hand, one per reach: orders of the same repos and scopes share one while it has more than its margin
 * left, and asks that come at once wait for one mint, so a busy bot stays far under a host's limit (GitCafe: 120 an
 * hour per installation). Kept in memory alone.
 */
export class Shared {
  readonly #held = new Map<string, HostToken>();
  readonly #running = new Map<string, Promise<HostToken | undefined>>();
  /** Moves on at each `clear`: a mint asked for before it is handed to its askers, and kept for nobody after. */
  #cleared = 0;

  static keyOf(ask: TokenAsk): string {
    const sorted = (xs: readonly string[]) => [...new Set(xs.map((x) => x.toLowerCase()))].sort().join(" ");
    return `${ask.host}\u0000${sorted(ask.repos)}\u0000${sorted(ask.scopes)}`;
  }

  /** The shared token for `ask` with more than `margin` left at `now()`, minted when there is none. */
  async get(source: TokenSource, ask: TokenAsk, now: () => number, margin: number): Promise<HostToken | undefined> {
    const key = Shared.keyOf(ask);
    const held = this.#held.get(key);
    if (held && held.expiresMs - now() > margin) return held;
    const running = this.#running.get(key);
    if (running) return running;
    const cleared = this.#cleared;
    const minting = mint(source, ask, now()).then((got) => {
      if (cleared !== this.#cleared) return got;
      if (got) this.#held.set(key, got);
      else this.#held.delete(key);
      return got;
    });
    this.#running.set(key, minting);
    try {
      return await minting;
    } finally {
      if (this.#running.get(key) === minting) this.#running.delete(key);
    }
  }

  /** Forgets every token in hand (of `host` alone, when named): the next ask mints. */
  clear(host?: TokenHost): void {
    this.#cleared++;
    for (const key of [...this.#running.keys()]) if (host === undefined || key.startsWith(`${host}\u0000`)) this.#running.delete(key);
    for (const key of [...this.#held.keys()]) if (host === undefined || key.startsWith(`${host}\u0000`)) this.#held.delete(key);
  }
}

/** What a node too old for these hosts is refused with, before a token is made for it or sent. */
export const UPDATE_NODE = "Update fleetd on that machine";

/** The refusal of machine `m`, whose node doesn't list `git_hosts`: it has no helper to keep a token to its host. */
export class NodeTooOld extends Error {
  constructor(m: string, host: TokenHost) {
    super(`fleetd on ${m} is too old to work on ${facts(host).name} repos. ${UPDATE_NODE}`);
  }
}

/** What a task launched while its host gave no token for its order is told, after its prompt: it starts anyway. */
export const tokenPending = (host: TokenHost): string => {
  const name = facts(host).name;
  return (
    `${name} gave fleetd no token for this order when you started (${name} may be unreachable from the workspace), so git ` +
    `fetch and git push to ${name} fail for now. fleetd tries again every minute, and the token reaches your next git ` +
    `command once ${name} answers: go on with what doesn't need ${name}, keep your work committed, and push once git works.`
  );
};

/** What the lead hears, once, when an order's token ended before the workspace could renew it. */
export const endedLine = (order: string, host: TokenHost, why: string): string => {
  const name = facts(host).name;
  return (
    `${order}: its agents' ${name} token ended and the workspace couldn't renew it (${scrubbed(why)}), so their git fetch and ` +
    `push to ${name} fail (${name} refuses the ended token) rather than use the machine's own login. The workspace tries ` +
    "again every minute and the agents get the new token at their next git command."
  );
};
