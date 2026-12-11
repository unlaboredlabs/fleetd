// Open on your phone: the web or desktop app, signed in to fleetd cloud, shows a QR code whose link carries a
// one-time grant (shared/phoneLink.ts). The scanner here, or iOS's Camera through fleetd.sh's page, hands it to
// handoffSignIn: one call trades it with the accounts service (ACCOUNTS_HANDOFF_PATH) for the account's email and a
// pairing code per workspace, then each pairs as a sign-in's does (account.ts finish), so the phone holds device keys
// of its own, listed in Devices and signed out there like any other. No WorkOS page and no session: the account kept
// has an empty session id, which sign-out has nothing to end for. The grant is never kept or logged.
import { ACCOUNTS_HANDOFF_PATH, readHandoff, type AccountsHandoffInput, type PairFailure } from "../desktop";
import { finish, type SignInOutcome, type SignInPorts } from "./account";

const CALL_TIMEOUT_MS = 20_000;

const OFFLINE: PairFailure = { code: "offline", message: "This phone can't reach fleetd.", fix: "Check your connection, then scan the code again." };
const UNREADABLE: PairFailure = { code: "", message: "fleetd's sign-in answered in a way this app doesn't understand.", fix: "Update the app, then try again." };

const text = (v: unknown): v is string => typeof v === "string" && v !== "" && v.length <= 500;

/** The service's own words for a refusal (`handoff_refused`: used or run out), else its status. */
const refusal = (json: unknown, status: number): PairFailure => {
  const { code, message, fix } = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (typeof code === "string" && text(message)) return text(fix) ? { code, message, fix } : { code, message };
  return { code: "", message: `fleetd's sign-in answered HTTP ${String(status)}.`, fix: "Try again in a moment." };
};

/** Signs the phone in with Open on your phone's grant: the account's workspaces paired, the one the code was shown in picked. */
export const handoffSignIn = async (ports: SignInPorts, grant: string): Promise<SignInOutcome> => {
  const body: AccountsHandoffInput = { grant, deviceName: ports.deviceName };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), CALL_TIMEOUT_MS);
  let response: Response;
  let json: unknown;
  try {
    response = await ports.fetch(`${ports.config.accountsUrl}${ACCOUNTS_HANDOFF_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: abort.signal,
      redirect: "error",
    });
    json = await response.json().catch(() => undefined);
  } catch {
    return { ok: false, failure: OFFLINE };
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) return { ok: false, failure: refusal(json, response.status) };
  const answer = readHandoff(json);
  if (answer === null) return { ok: false, failure: UNREADABLE };
  return finish(ports, answer, []);
};
