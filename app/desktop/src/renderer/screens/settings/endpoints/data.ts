// What the endpoints' pages read and write (`ai_connection*`): each write answers with the endpoint as it is now, shown
// at once in every list that has it. A switch or a size changed here shows before the answer; a refusal puts back the
// hub's own. A key goes through the app's main process, which seals it to each machine (secret.connection).
import { useMemo } from "react";
import type { AiConnection, AiConnectionFailure, AiConnectionModel, AiConnectionModelsGetOutput, AiConnectionsGetOutput, AiConnectionTried, Effort, ToolName } from "../../../../shared/contracts";
import { UNSAID_LEVELS } from "../../../../shared/connections";
import { CallError } from "../../../src/data/queries";
import { useData, useDataLayer, useHub, useToolQuery } from "../../../src/data/react";
import { CLOUD_NOT_READY, useMachines } from "../claudeParts";
import { useHubCall, useLive, useRefetch } from "../hub";

const noInput = {};
/** What names an endpoint's models besides its own pages. */
const PICKERS = ["ai_picks_get", "ai_chip_catalog", "ai_models_get"] as const satisfies readonly ToolName[];
const TESTS = { timeoutMs: 120_000 } as const;

/** Whether this hub takes endpoints; one that doesn't keeps the page it always had. */
export const useServesEndpoints = (): boolean => useData((s) => s.features.includes("ai_connections"));

const NONE: readonly AiConnection[] = [];
/** `served` false: this hub has none, so it isn't asked. */
export function useEndpoints(served = true): { endpoints: readonly AiConnection[]; canEdit: boolean; error: unknown } {
  const read = useToolQuery("ai_connections_get", noInput, { enabled: useLive() && served });
  return { endpoints: read.data?.connections ?? NONE, canEdit: read.data?.canEdit === true, error: read.error ?? undefined };
}

/** Every model an endpoint lists; until that is read, those the endpoint itself comes with. */
export function useModels(endpoint: AiConnection): { models: readonly AiConnectionModel[]; reading: boolean; error: unknown } {
  const read = useToolQuery("ai_connection_models_get", { connectionId: endpoint.id }, { enabled: useLive() });
  return { models: read.data?.models ?? endpoint.models, reading: read.data === undefined && read.error === null, error: read.error ?? undefined };
}

export type ModelEdit = { enabled?: boolean; context?: number; efforts?: Effort[] | null };
export type Typed = { id?: string | undefined; name: string; address: string; key: string; noKey?: boolean; model?: { id: string; context: number } | undefined };
/** A test that passed names the endpoint; one that didn't says what about; `needsModel`, that it lists none. */
export type Tested = { id: string } | { failure: AiConnectionFailure } | { needsModel: true };

const tested = (out: AiConnectionTried, id?: string): Tested =>
  out.failure !== undefined ? { failure: out.failure } : out.needsModel === true ? { needsModel: true } : { id: out.connection?.id ?? id ?? "" };

const changed = (m: AiConnectionModel, edit: ModelEdit): AiConnectionModel => ({
  ...m,
  ...(edit.enabled === undefined ? {} : { enabled: edit.enabled }),
  ...(edit.context === undefined ? {} : { context: edit.context, contextSet: true as const }),
  ...(edit.efforts === undefined ? {} : { efforts: edit.efforts ?? m.effortsSaid ?? [...UNSAID_LEVELS] }),
});

export function useEndpointActions() {
  const layer = useDataLayer();
  const cloud = useHub().cloud === true;
  const call = useHubCall();
  const refetch = useRefetch();
  const { boxes } = useMachines();
  return useMemo(() => {
    const client = layer.queryClient;
    const listKey = layer.toolQuery("ai_connections_get", noInput).queryKey;
    const modelsKey = (id: string) => layer.toolQuery("ai_connection_models_get", { connectionId: id }).queryKey;
    /** Shows an endpoint as the hub answered it, in the list and in its own models. */
    const show = (now: AiConnection) => {
      client.setQueryData<AiConnectionsGetOutput>(listKey, (was) =>
        was === undefined ? was : { ...was, connections: was.connections.some((x) => x.id === now.id) ? was.connections.map((x) => (x.id === now.id ? now : x)) : [...was.connections, now].toSorted((a, b) => a.name.localeCompare(b.name)) },
      );
      client.setQueryData<AiConnectionModelsGetOutput>(modelsKey(now.id), (was) => {
        if (was === undefined) return was;
        const own = new Map(now.models.map((m) => [m.id, m]));
        const known = was.models.map((m) => own.get(m.id) ?? m);
        return { ...was, models: [...known, ...now.models.filter((m) => !was.models.some((x) => x.id === m.id))] };
      });
      refetch(PICKERS);
    };
    /** A test's answer: what it saved is shown, and the endpoint's models are read anew. */
    const settle = (out: AiConnectionTried, id?: string): Tested => {
      if (out.connection !== undefined) {
        show(out.connection);
        refetch(["ai_connection_models_get", "setup_list"]);
      }
      return tested(out, id);
    };
    return {
      /** Tests an address and a key, and saves them when the test passes. */
      save: async ({ id, name, address, key, noKey, model }: Typed): Promise<Tested> => {
        if (cloud && key.trim() !== "" && boxes.length === 0) throw new Error(CLOUD_NOT_READY);
        const out = await window.fleetd.secret.connection(layer.hub, {
          ...(id === undefined ? {} : { id }),
          name,
          address,
          ...(key.trim() !== "" ? { key } : noKey === true ? { noKey } : {}),
          ...(model === undefined ? {} : { model }),
          boxes,
        });
        if (!out.ok) throw new CallError(out.error);
        const result = out.output as AiConnectionTried;
        if (id === undefined && result.connection !== undefined) window.fleetd.app.metrics?.(layer.hub, "account_connected");
        return settle(result, id);
      },
      test: (id: string): Promise<Tested> => call("ai_connection_test", { connectionId: id }, TESTS).then((out) => settle(out, id)),
      remove: async (id: string): Promise<void> => {
        client.setQueryData(listKey, await call("ai_connection_remove", { connectionId: id }));
        refetch(PICKERS);
      },
      addModel: (id: string, model: { id: string; context: number }): Promise<Tested> => call("ai_connection_model_add", { connectionId: id, ...model }, TESTS).then((out) => settle(out, id)),
      setModel: async (id: string, model: string, edit: ModelEdit): Promise<void> => {
        const edited = (models: AiConnectionModel[]) => models.map((m) => (m.id === model ? changed(m, edit) : m));
        client.setQueryData<AiConnectionModelsGetOutput>(modelsKey(id), (was) => (was === undefined ? was : { ...was, models: edited(was.models) }));
        client.setQueryData<AiConnectionsGetOutput>(listKey, (was) => (was === undefined ? was : { ...was, connections: was.connections.map((x) => (x.id === id ? { ...x, models: edited(x.models) } : x)) }));
        try {
          show((await call("ai_connection_model_set", { connectionId: id, id: model, ...edit })).connection);
        } catch (x) {
          refetch(["ai_connections_get", "ai_connection_models_get"]);
          throw x;
        }
      },
      removeModel: async (id: string, model: string): Promise<void> => {
        const { connection } = await call("ai_connection_model_remove", { connectionId: id, id: model });
        client.setQueryData<AiConnectionModelsGetOutput>(modelsKey(id), (was) => (was === undefined ? was : { ...was, models: was.models.filter((m) => m.id !== model) }));
        show(connection);
      },
    };
  }, [layer, cloud, call, refetch, boxes]);
}
