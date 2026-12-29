// The vault's lead calls, for the leads area's dispatch (src/leads/calls.ts): a lead's 1Password imports
// (./import.ts), a browser session's fills (./fills.ts) and its sign-in forms (./sign_in.ts), and an agent's store of
// a secret it holds (./agent_store.ts), and a lead's share of its bot's variable with other bots (./share.ts).
import { LEAD_CALLS as STORE_CALLS } from "./agent_store.ts";
import { LEAD_CALLS as FILL_CALLS } from "./fills.ts";
import { LEAD_CALLS as IMPORT_CALLS } from "./import.ts";
import { vaultShare } from "./share.ts";
import { LEAD_CALLS as SIGN_IN_CALLS } from "./sign_in.ts";

export const LEAD_CALLS = { ...IMPORT_CALLS, ...FILL_CALLS, ...SIGN_IN_CALLS, ...STORE_CALLS, vault_share: vaultShare } as const;
