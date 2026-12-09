// The Agent connector's calls on a fleetd cloud workspace (the reading is shared/connector.ts): plain HTTP to the
// workspace's own address with this device's key, as Sign-in's are (signin.ts). The workspace answers who may change
// what (owners and admins) and refuses the rest in its own words.
import type { ConnectorOutcome } from "../../shared/cloud";
import { connectorCall, readConnectorAnswer, type ConnectorRequest } from "../../shared/connector";
import type { Fetch } from "../pairing/hubHttp";
import { call, odd, type KeyedTeam } from "./invites";

export const teamConnector = async (fetch: Fetch, team: KeyedTeam, request: ConnectorRequest): Promise<ConnectorOutcome> => {
  const { method, path, body } = connectorCall(request);
  const answer = await call(fetch, team, method, path, body);
  if (!answer.ok) return { ok: false, failure: answer.failure };
  const read = readConnectorAnswer(request, answer.body);
  return read === null ? odd(team) : { ok: true, answer: read };
};
