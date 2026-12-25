// Which account an agent on a model provider beside Claude runs on (Google's, for Antigravity), by the same rules as
// Claude's (D200): a person's work runs on their own sign-in when they made one, else on the workspace's key for the
// provider when members may use it; an order's agents are its starter's work; leads and work nobody started run on the
// workspace's key, else the owner's sign-in. The hub keeps each person's sign-in as where it is held and its plan
// (`model_accounts`), never the sign-in. The workspace's key for a provider and the switch that lets members use it are
// kept as before (providers.ts says where), so the rules themselves are Claude's `Setup`.
//
// At a launch on the provider's models the hub works out whose work it is (an order's starter, else the workspace's),
// sends the account in the launch (`modelAccount`) and records it per thread under the provider's name.
import type { ClaudeTest, ClaudeAccount, ModelSubscription } from "../../shared/contracts.ts";
import { connectionCompany, connectionModel } from "../../shared/connections.ts";
import type { ModelAccount } from "../../shared/sessions.ts";
import { ClaudeAccountStore, launchAccount, type NodeAccounts, type Refusal, Setup, type Whose, whoseForTask } from "../claude_accounts/index.ts";
import { activePeople } from "../claude_accounts/people.ts";
import { accountFromKey, type CurrentAccount, modelAccountKey } from "../claude_accounts/setup.ts";
import { roomReader } from "../claude_accounts/room.ts";
import type { HubDb } from "../store/db.ts";
import { PROVIDERS, providerOf, type Provider } from "./providers.ts";

export { offClaude, PROVIDERS, providerOf, providerFor, type Provider } from "./providers.ts";

const parse = <T>(data: string | undefined | null): T | undefined => {
  if (data == null) return undefined;
  try {
    return JSON.parse(data) as T;
  } catch {
    return undefined;
  }
};

// Private to the hub. Stored with the subscription so logout and a replacement login clear it atomically.
type Renewal = { machineId: string; fingerprint: string };
type StoredSubscription = ModelSubscription & { renewal?: Renewal };

/** One provider's records: each person's sign-in and pick. */
export class ModelAccountStore {
  constructor(
    private readonly db: HubDb,
    readonly provider: Provider,
  ) {}

  private machines = () => new Set(this.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines").all().map((r) => r.machine_id));

  /** As the machines there are now hold it, as Claude's subscriptions are read. */
  private present({ renewal: _, ...s }: StoredSubscription, machines: Set<string>): ModelSubscription {
    const out = { ...s, sealedOn: s.sealedOn.filter((x) => machines.has(x.machineId)) };
    if (s.lastTest && !machines.has(s.lastTest.machineId)) delete out.lastTest;
    return out;
  }

  subscription(person: string): ModelSubscription | undefined {
    const row = this.db.conn
      .query<{ data: string }, [string, string]>("SELECT data FROM model_accounts WHERE provider = ? AND account = ?")
      .get(this.provider.name, person);
    const s = parse<ModelSubscription>(row?.data);
    return s && this.present(s, this.machines());
  }

  pendingRenewal(person: string): Renewal | undefined {
    const row = this.db.conn.query<{ data: string }, [string, string]>("SELECT data FROM model_accounts WHERE provider = ? AND account = ?").get(this.provider.name, person);
    return parse<StoredSubscription>(row?.data)?.renewal;
  }

  /** Reserve before the remote mutation, not after its acknowledgement. */
  beginRenewal(person: string, { machineId, fingerprint }: Renewal): void {
    this.db.conn.query("UPDATE model_accounts SET data = json_set(data, '$.renewal', json(?)) WHERE provider = ? AND account = ?")
      .run(JSON.stringify({ machineId, fingerprint }), this.provider.name, person);
  }

  putSubscription(person: string, s: ModelSubscription): void {
    this.db.conn
      .query("INSERT INTO model_accounts (provider, account, data) VALUES (?, ?, ?) ON CONFLICT (provider, account) DO UPDATE SET data = excluded.data")
      .run(this.provider.name, person, JSON.stringify(s));
  }

  /** What a run said of the sign-in, kept as its last Test beside what else is stored (a renewal under way). */
  noteTest(person: string, said: ClaudeTest): void {
    this.db.conn
      .query("UPDATE model_accounts SET data = json_set(data, '$.lastTest', json(?)) WHERE provider = ? AND account = ?")
      .run(JSON.stringify(said), this.provider.name, person);
  }

  removeSubscription(person: string): boolean {
    return this.db.conn.query("DELETE FROM model_accounts WHERE provider = ? AND account = ?").run(this.provider.name, person).changes > 0;
  }

  /** Every person's sign-in, by person. */
  subscriptions(machines = this.machines()): Map<string, ModelSubscription> {
    const out = new Map<string, ModelSubscription>();
    const rows = this.db.conn
      .query<{ account: string; data: string }, [string]>("SELECT account, data FROM model_accounts WHERE provider = ? ORDER BY rowid")
      .all(this.provider.name);
    for (const r of rows) {
      const s = parse<ModelSubscription>(r.data);
      if (s) out.set(r.account, this.present(s, machines));
    }
    return out;
  }

  /** Every person's sign-in along with any durable pending renewal marker, in one query. */
  subscriptionsWithPending(machines = this.machines()): Map<string, { sub: ModelSubscription; pending?: Renewal }> {
    const out = new Map<string, { sub: ModelSubscription; pending?: Renewal }>();
    const rows = this.db.conn
      .query<{ account: string; data: string }, [string]>("SELECT account, data FROM model_accounts WHERE provider = ? ORDER BY rowid")
      .all(this.provider.name);
    for (const r of rows) {
      const s = parse<StoredSubscription>(r.data);
      if (s) out.set(r.account, { sub: this.present(s, machines), ...(s.renewal ? { pending: s.renewal } : {}) });
    }
    return out;
  }

  /** Everything `Setup.runsOn` reads for this provider, as it is now: its workspace key and Claude's switch. */
  setup(): Setup {
    const claude = new ClaudeAccountStore(this.db);
    const people = activePeople(this.db.conn);
    return new Setup(
      this.provider.hubKey(claude),
      claude.settings(),
      this.subscriptions(),
      people.find((p) => p.role === "owner")?.personId,
      new Map(people.map((p) => [p.personId, p.role])),
      this.provider.words,
      new Map(people.map((p) => [p.personId, p.name])),
      this.provider.name,
      roomReader(this.db),
    );
  }
}

/**
 * The account a session on `model` runs on, on `machine`, for a task of `order` (none: the workspace's work, as a lead
 * is): undefined when no provider beside Claude runs the model, or when nothing is set up for it (the node's own way:
 * the machine's sign-in); a Refusal when it can't run there.
 */
export function forLaunch(db: HubDb, model: string | undefined, order: string | undefined, machine: string, node: () => NodeAccounts, payer?: Whose, current?: CurrentAccount): ModelAccount | Refusal | undefined {
  const provider = providerOf(model);
  if (provider === undefined) return undefined;
  try {
    const setup = new ModelAccountStore(db, provider).setup();
    // An order's work is its starter's; a lead's first turn whoever asked for it (leads/payer.ts), else the hub's.
    const whose = order === undefined && payer !== undefined ? payer : whoseForTask(db, setup, order);
    const on = launchAccount(setup, whose, machine, node, current);
    if (on === undefined || "message" in on) return on;
    return { provider: provider.name, account: on };
  } catch (e) {
    return {
      message: `The workspace could not read its ${provider.title} accounts: ${e instanceof Error ? e.message : String(e)}.`,
      fix: "Try again; if it keeps failing, run fleetd doctor on the workspace's machine.",
    };
  }
}

/**
 * Whether a session on `model` on `person`'s own plan on `machine` goes on on the workspace's key for that provider when
 * the plan hits its usage limit (SessionLaunch.keyFallback): the key is theirs to use and held there.
 */
export function keyFallback(db: HubDb, model: string | undefined, person: string, machine: string): boolean {
  try {
    const provider = providerOf(model);
    const setup = provider === undefined ? new ClaudeAccountStore(db).setup() : new ModelAccountStore(db, provider).setup();
    return setup.keyFallback(person, machine);
  } catch {
    return false;
  }
}

/** The key a thread on `account` keeps in thread_accounts, and its usage pauses follow. */
export const threadKey = (a: ModelAccount) => modelAccountKey(a.provider, a.account);

/** A thread_accounts key of a provider beside Claude, back to its account; undefined for Claude's own keys. */
export function fromThreadKey(key: string): ModelAccount | undefined {
  const at = key.indexOf(":");
  if (at < 0) return undefined;
  const provider = key.slice(0, at);
  const rest = key.slice(at + 1);
  if (!PROVIDERS.some((p) => p.name === provider)) return undefined;
  const account: ClaudeAccount | undefined = accountFromKey(rest);
  return account && { provider, account };
}

/**
 * Whether the lead of `machine` on its thread `threadId`, on a provider beside Claude, would launch now on another of
 * that provider's accounts the workspace set up than its thread did: its owner's sign-in removed with the workspace's key
 * there, or the key saved since. Its next turn then starts a fresh session on it, as a Claude lead's does
 * (claude_accounts `leadAccountMoved`). Never onto the machine's own sign-in, which may be anyone's.
 */
export function leadMoved(db: HubDb, machine: string, threadId: string): boolean {
  try {
    const key = new ClaudeAccountStore(db).threadAccountKey(machine, threadId);
    const was = key === undefined ? undefined : fromThreadKey(key);
    const provider = PROVIDERS.find((p) => p.name === was?.provider);
    if (was === undefined || provider === undefined) return false;
    const on = new ModelAccountStore(db, provider).setup().runsOn({ hub: true }, machine, key);
    return on.kind === "account" && modelAccountKey(provider.name, on.account) !== key;
  } catch {
    return false;
  }
}

/** The usage key of a model run on no one's account: its provider's own sign-in on the machine (`openai:local`), or the
 * added endpoint it is on (`@k3f9x2ab:local`), so a limit there holds only that endpoint's work. */
export function localUsageKey(model: string | undefined): string | undefined {
  const on = model === undefined ? undefined : connectionModel(model);
  if (on !== undefined) return `${connectionCompany(on.connectionId)}:local`;
  const provider = providerOf(model);
  return provider && `${provider.name}:local`;
}

/** The key of the account a task of `order` on `model` would run on, on `machine` (its usage pause holds it); a lead's
 * first turn, `payer`'s (as `forLaunch`). */
export function taskKey(db: HubDb, model: string | undefined, order: string | undefined, machine: string, payer?: Whose): string | undefined {
  const provider = providerOf(model);
  if (provider === undefined) return localUsageKey(model);
  try {
    const setup = new ModelAccountStore(db, provider).setup();
    const on = setup.runsOn(order === undefined && payer !== undefined ? payer : whoseForTask(db, setup, order), machine, undefined, "gate");
    if (on.kind === "machine_login") return localUsageKey(model);
    return on.kind === "account" ? modelAccountKey(provider.name, on.account) : undefined;
  } catch {
    return undefined;
  }
}

/** Why an order's agents on `model` have no account to run on anywhere; none when they have one. */
export function orderRefusal(db: HubDb, model: string | undefined, order: string, machine?: string): Refusal | undefined {
  const provider = providerOf(model);
  if (provider === undefined) return undefined;
  try {
    const setup = new ModelAccountStore(db, provider).setup();
    const on = setup.runsOn(whoseForTask(db, setup, order), machine);
    return on.kind === "refused" ? { message: on.message, fix: on.fix } : undefined;
  } catch {
    return undefined;
  }
}
