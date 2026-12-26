// Which Claude account each agent runs on (teams step 8, D200). The
// hub keeps the hub's API configuration, each person's subscription and choice, and the hub-wide switch, with each
// node's fingerprint and never a key or token (`claude_accounts`, `claude_choices`, `claude_settings`).
//
// At each launch the hub works out whose work it is (`whoseForTask`, a lead's turn's payer: leads/payer.ts) and what
// that runs on (`Setup.runsOn`), sends the account in the launch (and a lead's in each turn) and records it per thread
// (`thread_accounts`).
import type {
  GeminiKey,
  OpenaiKey,
  XaiKey,
  ClaudeAccount,
  ClaudeHubApi,
  ClaudeSealedOn,
  ClaudeSettings,
  ClaudeSubscription,
  ClaudeTest,
  ProjectRef,
} from "../../shared/contracts.ts";
import type { HubDb } from "../store/db.ts";
import { activePeople } from "./people.ts";
import { roomReader } from "./room.ts";
import { accountFromKey, accountKey, type CurrentAccount, launchAccount, leadAccountMoved, type NodeAccounts, type Refusal, Setup, type Whose } from "./setup.ts";

export {
  accountFromKey,
  accountKey,
  accountOf,
  newAccountId,
  CONNECT_REFUSAL,
  isRefusal,
  launchAccount,
  leadAccountMoved,
  type NodeAccounts,
  type Refusal,
  Setup,
  type Whose,
} from "./setup.ts";

const HUB = "hub";
/** The team's Gemini key's row, and the workspace's OpenAI key's: no person id looks like them. */
const GEMINI = "gemini";
const OPENAI = "openai";
const XAI = "xai";
/** What each account keeps of the machines: where it is held, and its last Test. */
type Held = { sealedOn: ClaudeSealedOn[]; lastTest?: ClaudeTest | null };
const WORKSPACE_KEYS: Record<string, string> = { "google:hub": GEMINI, "openai:hub": OPENAI, "xai:hub": XAI };
const rowOf = (key: string): string => WORKSPACE_KEYS[key] ?? key;
const MEMBERS_USE_HUB_API = "members_use_hub_api";
const parse = <T>(data: string | undefined | null): T | undefined => {
  if (data == null) return undefined;
  try {
    return JSON.parse(data) as T;
  } catch {
    return undefined;
  }
};

export class ClaudeAccountStore {
  constructor(private readonly db: HubDb) {}

  private machines(): Set<string> {
    return new Set(this.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines").all().map((r) => r.machine_id));
  }

  private get<T extends Held>(account: string): T | undefined {
    const row = this.db.conn.query<{ data: string }, [string]>("SELECT data FROM claude_accounts WHERE account = ?").get(account);
    const held = parse<T>(row?.data);
    return held && this.present(held);
  }

  /** The account as the machines there are now hold it: a machine removed since (a cloud machine, say) neither holds
   * it nor tested it, so its last Test is not the account's current result. */
  private present<T extends Held>(held: T, machines = this.machines()): T {
    const out = { ...held, sealedOn: held.sealedOn.filter((s) => machines.has(s.machineId)) };
    if (held.lastTest && !machines.has(held.lastTest.machineId)) delete out.lastTest;
    return out;
  }

  private put(account: string, value: unknown): void {
    this.db.conn
      .query("INSERT INTO claude_accounts (account, data) VALUES (?, ?) ON CONFLICT (account) DO UPDATE SET data = excluded.data")
      .run(account, JSON.stringify(value));
  }

  private remove(account: string): boolean {
    return this.db.conn.query("DELETE FROM claude_accounts WHERE account = ?").run(account).changes > 0;
  }

  /** The last Test of an account, by the key `thread_accounts` keeps (`hub`, `openai:hub`, a person's). */
  lastTest = (key: string): ClaudeTest | undefined => this.get<Held>(rowOf(key))?.lastTest ?? undefined;
  /** Where an account is held, by the key `thread_accounts` keeps; undefined with no row. */
  sealedOn = (key: string): ClaudeSealedOn[] | undefined => this.get<Held>(rowOf(key))?.sealedOn;
  /** What a run said of an account, kept as its last Test (hub/usage/last_test.ts). */
  noteTest(key: string, said: ClaudeTest): void {
    this.db.conn.query("UPDATE claude_accounts SET data = json_set(data, '$.lastTest', json(?)) WHERE account = ?").run(JSON.stringify(said), rowOf(key));
  }

  hubApi = () => this.get<ClaudeHubApi>(HUB);
  putHubApi = (api: ClaudeHubApi) => this.put(HUB, api);
  /** The team's Gemini API key (gemini_key_set): kept as the hub's API key is, never the key, only where it is. */
  geminiKey = () => this.get<GeminiKey>(GEMINI);
  putGeminiKey = (key: GeminiKey) => this.put(GEMINI, key);
  removeGeminiKey = () => this.remove(GEMINI);
  /** The workspace's OpenAI API key (openai_key_set): kept as the Gemini key is, never the key, only where it is. */
  openaiKey = () => this.get<OpenaiKey>(OPENAI);
  putOpenaiKey = (key: OpenaiKey) => this.put(OPENAI, key);
  removeOpenaiKey = () => this.remove(OPENAI);
  xaiKey = () => this.get<XaiKey>(XAI);
  putXaiKey = (key: XaiKey) => this.put(XAI, key);
  removeXaiKey = () => this.remove(XAI);
  removeHubApi = () => this.remove(HUB);
  subscription = (person: string) => this.get<ClaudeSubscription>(person);
  putSubscription = (person: string, s: ClaudeSubscription) => this.put(person, s);
  removeSubscription = (person: string) => this.remove(person);

  /** Every connected subscription, by person. */
  subscriptions(machines = this.machines()): Map<string, ClaudeSubscription> {
    const rows = this.db.conn
      .query<{ account: string; data: string }, [string, string, string, string]>("SELECT account, data FROM claude_accounts WHERE account NOT IN (?, ?, ?, ?) ORDER BY rowid")
      .all(HUB, GEMINI, OPENAI, XAI);
    const out = new Map<string, ClaudeSubscription>();
    for (const r of rows) {
      const s = parse<ClaudeSubscription>(r.data);
      if (s) out.set(r.account, this.present(s, machines));
    }
    return out;
  }

  /** All stored Claude accounts and workspace keys in one query, filtered to `machines`. */
  all(machines = this.machines()): {
    hubApi?: ClaudeHubApi;
    geminiKey?: GeminiKey;
    openaiKey?: OpenaiKey;
    xaiKey?: XaiKey;
    subscriptions: Map<string, ClaudeSubscription>;
  } {
    const rows = this.db.conn.query<{ account: string; data: string }, []>("SELECT account, data FROM claude_accounts ORDER BY rowid").all();
    let hubApi: ClaudeHubApi | undefined;
    let geminiKey: GeminiKey | undefined;
    let openaiKey: OpenaiKey | undefined;
    let xaiKey: XaiKey | undefined;
    const subscriptions = new Map<string, ClaudeSubscription>();
    for (const r of rows) {
      if (r.account === HUB) {
        const v = parse<ClaudeHubApi>(r.data);
        if (v) hubApi = this.present(v, machines);
      } else if (r.account === GEMINI) {
        const v = parse<GeminiKey>(r.data);
        if (v) geminiKey = this.present(v, machines);
      } else if (r.account === OPENAI) {
        const v = parse<OpenaiKey>(r.data);
        if (v) openaiKey = this.present(v, machines);
      } else if (r.account === XAI) {
        const v = parse<XaiKey>(r.data);
        if (v) xaiKey = this.present(v, machines);
      } else {
        const v = parse<ClaudeSubscription>(r.data);
        if (v) subscriptions.set(r.account, this.present(v, machines));
      }
    }
    return { hubApi, geminiKey, openaiKey, xaiKey, subscriptions };
  }

  /** The hub-wide switches; no row is the default. */
  settings(): ClaudeSettings {
    const row = this.db.conn.query<{ value: number }, [string]>("SELECT value FROM claude_settings WHERE key = ?").get(MEMBERS_USE_HUB_API);
    return { membersUseHubApi: row === null || row.value !== 0 };
  }

  setSettings(settings: ClaudeSettings): void {
    this.db.conn
      .query("INSERT INTO claude_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(MEMBERS_USE_HUB_API, settings.membersUseHubApi ? 1 : 0);
  }

  /** The Claude account a session was launched on; none for the machine's own login or another provider's account. */
  threadAccount(machineId: string, threadId: string): ClaudeAccount | undefined {
    const key = this.threadAccountKey(machineId, threadId);
    return key !== undefined ? accountFromKey(key) : undefined;
  }

  /** The key of the account a session was launched on, as its usage pauses follow it: Claude's `hub` or person id,
   * another provider's under its name (`google:hub`, model_accounts). */
  threadAccountKey(machineId: string, threadId: string): string | undefined {
    const row = this.db.conn
      .query<{ account: string }, [string, string]>("SELECT account FROM thread_accounts WHERE machine_id = ? AND thread_id = ?")
      .get(machineId, threadId);
    return row?.account;
  }

  /** All recorded thread account keys in one query, keyed by `${machineId}\0${threadId}`, for bulk replay. */
  allThreadAccountKeys(): Map<string, string> {
    const rows = this.db.conn
      .query<{ machine_id: string; thread_id: string; account: string }, []>("SELECT machine_id, thread_id, account FROM thread_accounts")
      .all();
    const out = new Map<string, string>();
    for (const r of rows) out.set(`${r.machine_id}\0${r.thread_id}`, r.account);
    return out;
  }

  setThreadAccount = (machineId: string, threadId: string, account: ClaudeAccount): void => this.setThreadAccountKey(machineId, threadId, accountKey(account));

  setThreadAccountKey(machineId: string, threadId: string, key: string): void {
    this.db.conn
      .query(
        `INSERT INTO thread_accounts (machine_id, thread_id, account) VALUES (?, ?, ?)
         ON CONFLICT (machine_id, thread_id) DO UPDATE SET account = excluded.account`,
      )
      .run(machineId, threadId, key);
  }

  /** Everything `Setup.runsOn` reads, as it is now. */
  setup(): Setup {
    const people = activePeople(this.db.conn);
    const { hubApi, subscriptions } = this.all();
    let owner: string | undefined;
    const roles = new Map<string, (typeof people)[number]["role"]>();
    const names = new Map<string, string>();
    for (const p of people) {
      if (owner === undefined && p.role === "owner") owner = p.personId;
      roles.set(p.personId, p.role);
      names.set(p.personId, p.name);
    }
    return new Setup(hubApi, this.settings(), subscriptions, owner, roles, undefined, names, "claude", roomReader(this.db));
  }
}

/** The person who started order `id` (its workstream record's `startedBy`). */
export function startedBy(db: HubDb, id: string): string | undefined {
  const n = /^W([1-9][0-9]{0,9})$/.exec(id)?.[1];
  if (n === undefined) return undefined;
  const row = db.conn.query<{ data: string }, [number]>("SELECT data FROM workstreams WHERE n = ?").get(Number(n));
  return parse<{ startedBy?: { personId?: string } }>(row?.data)?.startedBy?.personId;
}

/** A personal order never becomes shared, even when its starter leaves. */
export function whoseForTask(db: HubDb, setup: Setup, order?: string): Whose {
  const started = order !== undefined ? startedBy(db, order) : undefined;
  if (started === undefined) return { hub: true };
  return setup.roles.has(started) ? { person: started } : { removed: true };
}

/** Whose a lead's turn is when no person asked for it: the hub's (D491). A person's ask is theirs (leads/payer.ts). */
export const whoseForLead = (): Whose => ({ hub: true });

const unread = (error: unknown): Refusal => ({
  message: `The workspace could not read its Claude accounts: ${error instanceof Error ? error.message : String(error)}.`,
  fix: "Try again; if it keeps failing, run fleetd doctor on the workspace's machine.",
});

/** `launchAccount` for a task of `order` in project `r` on `machine`. */
export function forTask(db: HubDb, node: (m: string) => NodeAccounts, r: ProjectRef, order: string | undefined, machine: string, current?: CurrentAccount) {
  try {
    const setup = new ClaudeAccountStore(db).setup();
    return launchAccount(setup, whoseForTask(db, setup, order), machine, () => node(machine), current);
  } catch (e) {
    return unread(e);
  }
}

/** `launchAccount` for the lead of project `r` on `runMachine` (default: `r.machineId`), for a turn `whose` is. */
export function forLead(db: HubDb, node: (m: string) => NodeAccounts, r: ProjectRef, runMachine = r.machineId, whose: Whose = whoseForLead(), current?: CurrentAccount) {
  try {
    const setup = new ClaudeAccountStore(db).setup();
    return launchAccount(setup, whose, runMachine, () => node(runMachine), current);
  } catch (e) {
    return unread(e);
  }
}

/** `leadAccountMoved` for the lead of project `r`, on its thread `threadId` running on `runMachine`. */
export function leadMoved(db: HubDb, r: ProjectRef, threadId: string, runMachine = r.machineId): boolean {
  try {
    const s = new ClaudeAccountStore(db);
    // A lead on another provider's account (model_accounts) keeps its thread: Claude's changes don't move it.
    if (s.threadAccountKey(runMachine, threadId)?.includes(":")) return false;
    return leadAccountMoved(s.setup(), runMachine, s.threadAccount(runMachine, threadId));
  } catch {
    return false;
  }
}

/** The refusal an order would meet anywhere, before any agent is spawned for it. */
export function orderRefusal(db: HubDb, r: ProjectRef, order: string, machine?: string): Refusal | undefined {
  try {
    const setup = new ClaudeAccountStore(db).setup();
    const on = setup.runsOn(whoseForTask(db, setup, order), machine);
    return on.kind === "refused" ? { message: on.message, fix: on.fix } : undefined;
  } catch (e) {
    return unread(e);
  }
}

/** The key of the account a task would run on, on `machine`: whose usage pause holds it. */
export function taskAccountKey(db: HubDb, r: ProjectRef, order: string | undefined, machine: string): string | undefined {
  try {
    const setup = new ClaudeAccountStore(db).setup();
    const on = setup.runsOn(whoseForTask(db, setup, order), machine, undefined, "gate");
    return on.kind === "account" ? accountKey(on.account) : undefined;
  } catch {
    return undefined;
  }
}

/** The key of the account the lead of project `r` runs on (`runMachine` defaults to `r.machineId`). */
export function leadAccountKey(db: HubDb, r: ProjectRef, runMachine = r.machineId, payer?: Whose): string | undefined {
  try {
    const setup = new ClaudeAccountStore(db).setup();
    const on = setup.runsOn(payer ?? whoseForLead(), runMachine, undefined, "gate");
    return on.kind === "account" ? accountKey(on.account) : undefined;
  } catch {
    return undefined;
  }
}
