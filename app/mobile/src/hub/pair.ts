// Pairing, as the desktop app pairs (app/desktop/src/main/pairing): the person types the hub's address and a code
// from `fleetd pair` on the hub, and `POST <hub>/pair {code, deviceName}` trades it for this phone's own key. No auth
// header: the code is the credential, so it goes to the typed address only, never where a redirect points. React
// Native's fetch may follow one anyway (its XMLHttpRequest does), so an answer from another URL is refused too.
import { CODE_SHAPE, hubOrigin, normalizeCode, type PairFailure } from "../desktop";
import { CLOUD_CODE } from "./pairLink";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const PAIR_TIMEOUT_MS = 15_000;

export interface Paired {
  /** The hub's origin as typed, which the app connects to (the hub's own idea of its URL may not be reachable here). */
  readonly hub: string;
  readonly key: string;
  readonly hubName: string;
}

export type PairResult = { readonly ok: true; readonly paired: Paired } | { readonly ok: false; readonly failure: PairFailure };

const NEW_CODE = `Run \`fleetd pair\` on your workspace's machine and type the code it prints. ${CLOUD_CODE}`;

/** The hub's refusals of a code, in the phone's words (the hub's are a terminal's). */
const CODE_REFUSED: Readonly<Record<string, string>> = {
  pair_code_expired: "This pairing code has expired: a code works for 15 minutes.",
  pair_code_invalid: "This pairing code was already used, or isn't one this workspace made.",
};
const NEW_SCAN = `Show a new code from your workspace (\`fleetd pair\`, or the desktop app) and scan or type it. ${CLOUD_CODE}`;

const failed = (message: string, fix?: string): PairResult => ({ ok: false, failure: fix === undefined ? { code: "", message } : { code: "", message, fix } });

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
};

const str = (v: unknown): v is string => typeof v === "string";

export const pair = async (fetch: Fetch, hub: string, typed: string, deviceName: string): Promise<PairResult> => {
  const origin = hubOrigin(hub);
  if (!origin.ok) return { ok: false, failure: origin.failure };
  const code = normalizeCode(typed);
  if (code === null) return failed(CODE_SHAPE, NEW_CODE);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PAIR_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${origin.origin}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, deviceName }),
      signal: abort.signal,
      redirect: "error",
    });
  } catch {
    return failed(
      abort.signal.aborted ? `${origin.origin} didn't answer within ${String(PAIR_TIMEOUT_MS / 1000)} s.` : `Can't reach ${origin.origin}.`,
      "Check the workspace is running and that this phone can reach it: if it's on your Tailscale network, that Tailscale is on.",
    );
  } finally {
    clearTimeout(timer);
  }
  const answered = typeof response.url === "string" ? response.url.toLowerCase() : "";
  if (response.redirected || (answered !== "" && answered !== `${origin.origin}/pair`.toLowerCase())) {
    return failed(`${origin.origin} redirected the pairing to another address.`, "Type the workspace's own address: the one `fleetd pair` prints.");
  }
  const body = (await readJson(response)) as Record<string, unknown> | undefined;
  if (response.ok) {
    const { key, hubName } = body ?? {};
    return str(key) && key !== "" && str(hubName)
      ? { ok: true, paired: { hub: origin.origin, key, hubName } }
      : failed(`${origin.origin} answered, but not like a fleetd workspace.`, "Check the address is your fleetd workspace's.");
  }
  const { code: hubCode, message, fix } = body ?? {};
  const refused = str(hubCode) ? CODE_REFUSED[hubCode] : undefined;
  if (str(hubCode) && refused !== undefined) return { ok: false, failure: { code: hubCode, message: refused, fix: NEW_SCAN } };
  if (str(hubCode) && str(message) && message !== "") {
    return { ok: false, failure: str(fix) ? { code: hubCode, message, fix } : { code: hubCode, message } };
  }
  return failed(`${origin.origin} answered ${String(response.status)}.`, "Check the address is your fleetd workspace's.");
};
