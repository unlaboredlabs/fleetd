// The Agent connector on the phone (desktop/src/shared/connector.ts, whose words and reading it shares): plain calls to
// a fleetd cloud team's own address with this phone's key, as billing.ts makes them. A self-hosted hub has none of it.
import { connectorCall, readConnectorAnswer, type ConnectorAnswer, type ConnectorRequest } from "../../desktop/src/shared/connector";
import { call, type Got } from "./billing";
import type { KeptHub } from "./cloud/account";

export * from "../../desktop/src/shared/connector";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** One request to the team; its answer read through the shared reader, so a list never carries a key or a secret. */
export const connector = async <R extends ConnectorRequest>(
  hub: Pick<KeptHub, "hub" | "key" | "hubName">,
  request: R,
  fetch: Fetch = globalThis.fetch,
): Promise<Got<Extract<ConnectorAnswer, { op: R["op"] }>>> => {
  const c = connectorCall(request);
  const got = await call(fetch, hub, c.method, c.path, c.body);
  if (!got.ok) return got;
  const answer = readConnectorAnswer(request, got.value);
  if (answer === null) return { ok: false, failure: { message: `${hub.hubName} answered in a way this app doesn't read.`, fix: "Update fleetd, then try again." } };
  return { ok: true, value: answer as Extract<ConnectorAnswer, { op: R["op"] }> };
};
