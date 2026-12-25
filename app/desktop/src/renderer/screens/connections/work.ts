// What Connections' list, pages and forms share: the bots a connection may go to, saving a server, and its Test.
import { useState } from "react";
import type { McpServer, McpServerSetOutput, ProjectRef, ProjectSummary } from "../../../shared/contracts";
import type { McpServerRequest } from "../../../shared/ipc";
import { machineLabel } from "../../../shared/providers";
import { CallError } from "../../src/data/queries";
import { useData, useDataLayer } from "../../src/data/react";
import { errorText, useHubCall, useRefetch } from "../settings/hub";
import { useProjects } from "../settings/parts";
import { withBots, withEnabled, type Tested } from "./model";
import { requestOf } from "./signInModel";

export interface Bot extends ProjectRef {
  readonly title: string;
  /** The bot itself, for its face. */
  readonly project: ProjectSummary;
}

/** The bots a server may be given: every bot on the hub that isn't archived, by name. */
export function useBots(): Bot[] {
  const projects = useProjects();
  return (projects ?? []).filter((p) => p.archivedAt === undefined).map((p) => ({ machineId: p.machineId, projectId: p.projectId, title: p.title, project: p }));
}

/** A machine's name, for where a Test ran. */
export const useMachineName = () => {
  const machines = useData((d) => d.machines);
  return (id: string) => machineLabel(machines, id);
};

/** Saves through main (which seals nothing here: values are plain, kept or vault items) and reads again. */
export function useSave() {
  const { hub } = useDataLayer();
  const refetch = useRefetch();
  return async (request: McpServerRequest): Promise<McpServer> => {
    const out = await window.fleetd.secret.mcpServer(hub, request);
    if (!out.ok) throw new CallError(out.error);
    refetch(["mcp_servers_get", "setup_list"]);
    return (out.output as McpServerSetOutput).server;
  };
}

/** A server's own key: the team's by name, a bot's by the bot and its name. */
export const rowKey = ({ scope, name }: McpServer) => `${scope.kind === "global" ? "" : `${scope.machineId}/${scope.projectId}`}:${name}`;

/** Turning a saved server on or off and giving it to bots, saved at once; what went wrong stays until the next try. */
export function useChange(server: McpServer) {
  const save = useSave();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = (request: McpServerRequest) => {
    setBusy(true);
    setProblem(null);
    save(request)
      .catch((e: unknown) => setProblem(errorText(e)))
      .finally(() => setBusy(false));
  };
  return {
    busy,
    problem,
    turn: (on: boolean) => run(requestOf(withEnabled(server, on))),
    give: (bots: ProjectRef[] | undefined) => run(requestOf(withBots(server, bots))),
  };
}

/** Tests a saved server, its outcome kept by name for its row until the server is saved again, as the hub keeps it. */
export function useTests() {
  const hubCall = useHubCall();
  const refetch = useRefetch();
  const [tests, setTests] = useState<Readonly<Record<string, { readonly updatedAt: string; readonly tested: Tested | "testing" }>>>({});
  const keep = (server: McpServer, tested: Tested | "testing") => setTests((t) => ({ ...t, [rowKey(server)]: { updatedAt: server.updatedAt, tested } }));
  const run = async (server: McpServer): Promise<Tested> => {
    keep(server, "testing");
    const tested = await hubCall("mcp_server_test", { scope: server.scope, name: server.name }).then(
      (out): Tested => ({ machineId: out.machineId, result: out.result }),
      (e: unknown): Tested => ({ error: errorText(e) }),
    );
    keep(server, tested);
    // The hub keeps a Test that failed, and drops it once one passes: the list reads the server as it is now.
    refetch(["mcp_servers_get"]);
    return tested;
  };
  const of = (s: McpServer): Tested | "testing" | undefined => {
    const kept = tests[rowKey(s)];
    return kept?.updatedAt === s.updatedAt ? kept.tested : undefined;
  };
  return { of, run };
}
export type Tests = ReturnType<typeof useTests>;
