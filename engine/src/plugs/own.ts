// What is another matter where one team runs fleetd on computers of its own: plugs as in ../plugs.ts, whose rules hold
// here too. Unlike the others, their usual answer is the one of a service that runs fleetd for many teams:
// a self-hosted start fills them.
import type { BrowserRetention, ClaudeSeal, KnownModelProvider, Person } from "fleetd/contracts";
import type { Setup } from "fleetd/hub/claude_accounts/setup";
import type { ConnectionProbe } from "fleetd/shared/connections";
import type { ToolError } from "fleetd/shared/errors";
import type { Service, Tx } from "../area.ts";
import type { Out } from "../vault/claude_tools.ts";
import type { On } from "../vault/passes.ts";
import type { Held } from "../vault/secret_spread.ts";
import { plug } from "../plugs.ts";

/** How long and how much of its recordings a bot keeps while no admin chose; undefined where that is what the team may keep in all (`keepOf`). */
export const recordingsKept = plug((): BrowserRetention | undefined => undefined);

/** What a test of the model endpoint at `address` is made with: a key just sealed to `seals`' machines, the one that the machines `saved.on` keep for the endpoint, or none. */
export type MachineProbe = (out: Out, input: { address: string; seals: readonly ClaudeSeal[]; saved?: { id: string; on: readonly string[] }; model?: string }) => Promise<ConnectionProbe>;
/** Where the team's own machines test its model endpoints and alone keep their keys: how one is asked. Undefined where the service tests them and keeps a copy of each key (`testConnection`, `trialKey` and `saveConnectionKey` in ./machines.ts). */
export const machineProbe = plug((): MachineProbe | undefined => undefined);

/** As which service a tool server's sign-in and a push to the team's relay call out: the guarded fetch (src/artifacts/fetch.ts) keeps its rules by service, and a service that fetches for many teams reaches public addresses alone. On a team's own computer both may be on it or on its network. */
export const callsAs = plug((service: Service): Service => service);

/** Whose sign-in: Claude's, or another provider's. */
export type SigninTo = KnownModelProvider | "claude";
/** Where the team's own machines alone sign its people in to models and keep what comes of it. */
export type MachineSignins = {
  /** The machine a new sign-in starts on; throws when none can. `wish`: the machine asked for, and which of the person's accounts it is for. */
  starts(tx: Tx, to: SigninTo, setup: Setup, person: string, wish: { machineId?: unknown; add?: true; accountId?: string }): Promise<string>;
  /** Throws when `machine`, where a sign-in started, can't go on with it now. */
  waits(tx: Tx, to: SigninTo, machine: string): Promise<void>;
  /** The person's sign-in was removed: said in the workspace's news. */
  removed(tx: Tx, now: number, to: KnownModelProvider, person: Person): Promise<void>;
  /** The sign-ins machines hold, each brought from one that has it to those that lack it (src/vault/secret_spread.ts). */
  held(tx: Tx): Promise<Held[]>;
  /** Renews the sign-ins that end soon, each on one machine that holds it, every `renewEverySeconds`. */
  renew(on: On): Promise<void>;
  renewEverySeconds: number;
};
/** Undefined where the service has computers of its own to sign in on, and keeps the sign-ins itself. */
export const machineSignins = plug((): MachineSignins | undefined => undefined);

/** Google on a Composio key the team brings itself, while `googleOpen` (./sign_in.ts) says whether one is there that works. */
export type OwnGoogle = {
  /** Connect's refusal without one. */
  needsKey(): ToolError;
  /** What an agent's call, and Test, say without one. */
  readonly off: { readonly call: string; readonly test: string };
  /** Whether Composio can tell of new mail: by an address of this service it reaches, and with a key that may. Else each watch looks by itself. */
  tellsMail(service: Service, team: string): Promise<boolean>;
};
/** Undefined where Google runs on the service's own key: a failure is then on the service's side, and nobody is asked for a key. */
export const ownGoogle = plug((): OwnGoogle | undefined => undefined);
