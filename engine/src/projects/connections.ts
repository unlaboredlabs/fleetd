// The model endpoints a team added and their models (the hub's hub/connections/store.ts), in `ai_connections` and
// `ai_connection_models`. What an endpoint may be, how lists merge and what is shown is the hub's own
// `fleetd/hub/connections/rules`; here the rows are read into its shapes. The key is never here: only that there is
// one, and which machines hold it.
import type { AiConnectionKind, AiConnectionProblem, AiModel, ClaudeSealedOn, Effort, PersonRef } from "fleetd/contracts";
import { type ConnectionModelRow, type ConnectionRow, launchOf, type LaunchRefusal, modelNameOf, pickable, runKind } from "fleetd/hub/connections/rules";
import type { EndpointModelOf } from "fleetd/hub/workspace_usage/read";
import { endpointNameOf } from "fleetd/shared/ai_models";
import { connectionCompany, connectionModel, connectionModelName, isConnectionModel, type ListedModel, type SessionConnection } from "fleetd/shared/connections";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { together, type Tx } from "../area.ts";
import { endpointReach } from "../plugs.ts";
import { serviceLabel } from "../plugs/words.ts";
import { settingsPath } from "../settings_path.ts";
import { destination, lastIn } from "../tailnet/destination.ts";

/** An endpoint with where its key is. */
export type Connection = ConnectionRow & { sealedOn: ClaudeSealedOn[]; updatedAt: string };

type Raw = {
  id: string; name: string; address: string; kinds: string; key_header: string; has_key: string; sealed_on: string;
  tested_at: string; updated_at: string;
  problem_kind: string | null; problem_text: string | null; problem_since: string | null; problem_until: string | null;
};
type RawModel = { id: string; facts: string; typed: string; gone: string; enabled: string; context: string | null; efforts: string | null };

const modelOf = (r: RawModel): ConnectionModelRow => ({
  id: r.id,
  facts: JSON.parse(r.facts) as ListedModel,
  typed: Number(r.typed) === 1,
  gone: Number(r.gone) === 1,
  enabled: Number(r.enabled) === 1,
  ...(r.context === null ? {} : { context: Number(r.context) }),
  ...(r.efforts === null ? {} : { efforts: JSON.parse(r.efforts) as Effort[] }),
});

const connectionOf = (r: Raw): Connection => ({
  id: r.id,
  name: r.name,
  address: r.address,
  kinds: JSON.parse(r.kinds) as AiConnectionKind[],
  keyHeader: r.key_header === "x-api-key" ? "x-api-key" : "bearer",
  hasKey: Number(r.has_key) === 1,
  sealedOn: JSON.parse(r.sealed_on) as ClaudeSealedOn[],
  testedAt: r.tested_at,
  updatedAt: r.updated_at,
  ...(r.problem_kind === null
    ? {}
    : { problem: { kind: r.problem_kind, text: r.problem_text ?? "", since: r.problem_since ?? r.updated_at, ...(r.problem_until === null ? {} : { until: r.problem_until }) } as AiConnectionProblem }),
});

/** Its columns, `sealed_on` without machines removed since. */
const row = (tx: Tx) => tx`c.id, c.name, c.address, c.kinds, c.key_header, c.has_key, c.tested_at, c.updated_at, c.problem_kind, c.problem_text, c.problem_since, c.problem_until,
  (select coalesce(jsonb_agg(s order by s ->> 'machineId'), '[]')::text from jsonb_array_elements(c.sealed_on::jsonb) s where exists (select 1 from machines m where m.machine_id = s ->> 'machineId')) as sealed_on`;
const model = (tx: Tx) => tx`id, facts, typed, gone, enabled, context, efforts`;

/** Every endpoint, by name. */
export async function connections(tx: Tx): Promise<Connection[]> {
  return (await tx<Raw[]>`select ${row(tx)} from ai_connections c order by lower(c.name), c.id`).map(connectionOf);
}

/** One endpoint; with `lock`, held until the transaction ends, so two changes of it run one after the other. */
export async function connection(tx: Tx, id: string, lock = false): Promise<Connection | undefined> {
  const [found] = await tx<Raw[]>`select ${row(tx)} from ai_connections c where c.id = ${id} ${lock ? tx`for update of c` : tx``}`;
  return found && connectionOf(found);
}

/** Saved as `c` is; `added`: only when it is new, else only while it is there. False: it wasn't. */
export async function putConnection(tx: Tx, c: Omit<Connection, "problem">, by: PersonRef, added = false): Promise<boolean> {
  const as = [JSON.stringify(c.kinds), c.hasKey ? 1 : 0, JSON.stringify(c.sealedOn), JSON.stringify(by)] as const;
  const rows = added
    ? await tx`insert into ai_connections (id, name, address, kinds, key_header, has_key, sealed_on, tested_at, created_at, updated_at, updated_by)
        values (${c.id}, ${c.name}, ${c.address}, ${as[0]}, ${c.keyHeader}, ${as[1]}, ${as[2]}, ${c.testedAt}, ${c.updatedAt}, ${c.updatedAt}, ${as[3]}) returning id`
    : await tx`update ai_connections set name = ${c.name}, address = ${c.address}, kinds = ${as[0]}, key_header = ${c.keyHeader}, has_key = ${as[1]}, sealed_on = ${as[2]},
        tested_at = ${c.testedAt}, updated_at = ${c.updatedAt}, updated_by = ${as[3]} where id = ${c.id} returning id`;
  return rows.length > 0;
}

/** Where the key is, as a machine that joined gets it. */
export async function putSealedOn(tx: Tx, id: string, on: ClaudeSealedOn[]): Promise<void> {
  await tx`update ai_connections set sealed_on = ${JSON.stringify(on)} where id = ${id}`;
}

/** `machines` forgot its key: none of them holds one, not even one saved again meanwhile. True: there is a key now, to bring them. */
export async function forgotten(tx: Tx, id: string, machines: string[]): Promise<boolean> {
  const now = await connection(tx, id, true);
  if (!now?.sealedOn.length) return false;
  await putSealedOn(tx, id, now.sealedOn.filter((x) => x.machineId === RUNNER_ID || !machines.includes(x.machineId)));
  return true;
}

/** What is wrong with it now, or nothing. */
export async function putProblem(tx: Tx, id: string, p: AiConnectionProblem | undefined): Promise<void> {
  await tx`update ai_connections set problem_kind = ${p?.kind ?? null}, problem_text = ${p?.text ?? null}, problem_since = ${p?.since ?? null}, problem_until = ${p?.until ?? null} where id = ${id}`;
}

export async function removeConnection(tx: Tx, id: string): Promise<void> {
  await tx`delete from ai_connection_models where connection_id = ${id}`;
  await tx`delete from ai_connections where id = ${id}`;
}

/** All its models: those on first, then as the endpoint lists them. */
export async function connectionModels(tx: Tx, id: string): Promise<ConnectionModelRow[]> {
  return (await tx<RawModel[]>`select ${model(tx)} from ai_connection_models where connection_id = ${id} order by enabled desc, n`).map(modelOf);
}

/** What each endpoint's card shows: its models on, typed or changed by a person, and how many it lists. */
export async function cards(tx: Tx): Promise<Map<string, { kept: ConnectionModelRow[]; listed: number }>> {
  const [kept, listed] = await together(
    tx<(RawModel & { connection_id: string })[]>`select connection_id, ${model(tx)} from ai_connection_models
      where enabled = 1 or typed = 1 or gone = 1 or context is not null or efforts is not null order by enabled desc, n`,
    tx<{ connection_id: string; n: string }[]>`select connection_id, count(*) filter (where typed = 0 and gone = 0) as n from ai_connection_models group by connection_id`,
  );
  const out = new Map(listed.map((l) => [l.connection_id, { kept: [] as ConnectionModelRow[], listed: Number(l.n) }]));
  for (const m of kept) out.get(m.connection_id)?.kept.push(modelOf(m));
  return out;
}

export async function connectionModelRow(tx: Tx, id: string, name: string): Promise<ConnectionModelRow | undefined> {
  const [found] = await tx<RawModel[]>`select ${model(tx)} from ai_connection_models where connection_id = ${id} and id = ${name}`;
  return found && modelOf(found);
}

/** Its models as `rows` has them, in that order, and no others. */
export async function putModels(tx: Tx, id: string, rows: readonly ConnectionModelRow[], at: string): Promise<void> {
  await tx`delete from ai_connection_models where connection_id = ${id}`;
  await write(tx, id, rows, at);
}

export const putModel = (tx: Tx, id: string, r: ConnectionModelRow, at: string): Promise<void> => write(tx, id, [r], at);

/** In one statement: an endpoint may list thousands. */
async function write(tx: Tx, id: string, rows: readonly ConnectionModelRow[], at: string): Promise<void> {
  if (rows.length === 0) return;
  const json = JSON.stringify(rows.map((r) => ({
    id: r.id, facts: JSON.stringify(r.facts), typed: r.typed ? 1 : 0, gone: r.gone ? 1 : 0, enabled: r.enabled ? 1 : 0,
    context: r.context ?? null, efforts: r.efforts === undefined ? null : JSON.stringify(r.efforts),
  })));
  await tx`insert into ai_connection_models (connection_id, id, facts, typed, gone, enabled, context, efforts, updated_at)
    select ${id}, r.id, r.facts, r.typed, r.gone, r.enabled, r.context, r.efforts, ${at}
    from rows from (jsonb_to_recordset(${json}::text::jsonb) as (id text, facts text, typed bigint, gone bigint, enabled bigint, context bigint, efforts text)) with ordinality r order by r.ordinality
    on conflict (team_id, connection_id, id) do update set facts = excluded.facts, typed = excluded.typed, gone = excluded.gone, enabled = excluded.enabled,
      context = excluded.context, efforts = excluded.efforts, updated_at = excluded.updated_at`;
}

export async function removeModel(tx: Tx, id: string, name: string): Promise<void> {
  await tx`delete from ai_connection_models where connection_id = ${id} and id = ${name}`;
}

/** The endpoint and the model a pick or a profile names; undefined when either is gone. */
export async function named(tx: Tx, name: string): Promise<{ connection: Connection; model: ConnectionModelRow } | undefined> {
  const on = connectionModel(name);
  if (on === undefined) return undefined;
  const [c, m] = await together(connection(tx, on.connectionId), connectionModelRow(tx, on.connectionId, on.model));
  return c === undefined || m === undefined ? undefined : { connection: c, model: m };
}

/** Whether a computer of the team's calls an endpoint at the address it was added with, wherever that leads: only when `endpointReach` says so in full. A check that fails allows nothing more. */
function asAdded(): boolean {
  try {
    return endpointReach() === "as_added";
  } catch (error) {
    console.error(`which addresses a model endpoint may be at was not read, so only public ones are: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** What a launch on `name` on `machine` carries, or why it can't run there; undefined for a built-in provider's model. */
export async function launchConnection(tx: Tx, name: string | undefined, machine: string): Promise<SessionConnection | LaunchRefusal | undefined> {
  const on = name === undefined ? undefined : connectionModel(name);
  if (on === undefined) return undefined;
  const [c, m] = await together(connection(tx, on.connectionId), connectionModelRow(tx, on.connectionId, on.model));
  const launch = launchOf(on.model, c, m, c?.sealedOn.some((s) => s.machineId === machine) === true, machine === RUNNER_ID ? serviceLabel() : machine);
  if (machine === RUNNER_ID || "message" in launch || asAdded()) return launch;
  // A computer of the team's calls the endpoint itself: it is told what the address may resolve to there, by the rule
  // the service's own calls follow. A start on fleetd's computers returned above: it needs no such rule.
  const tailnet = await lastIn(tx);
  if (destination(new URL(launch.address).hostname, tailnet) !== "tailnet") return { ...launch, reach: "public" };
  // Every tailnet has the same addresses, so the computer is told which one is the team's, never left to guess.
  if (!tailnet.suffix) return { message: `${launch.name} is on a tailnet, and fleetd doesn't know which one is this workspace's.`, fix: `An owner or admin connects Tailscale in ${settingsPath("Connections")}. Then start it again.` };
  return { ...launch, reach: { tailnet: tailnet.suffix } };
}

/** …why it can't, alone. */
export async function connectionRefusal(tx: Tx, name: string | undefined, machine: string): Promise<LaunchRefusal | undefined> {
  const on = await launchConnection(tx, name, machine);
  return on !== undefined && "message" in on ? on : undefined;
}

/** How a session on `name` reaches its endpoint, as its launch took it; undefined for a built-in provider's model. A lead
 * launched on another one starts again (src/leads/start.ts `sessionSettings`), as its session keeps the one it has. */
export async function endpointReached(tx: Tx, name: string | undefined): Promise<string | undefined> {
  const on = name === undefined ? undefined : connectionModel(name);
  const c = on && (await connection(tx, on.connectionId));
  return c && [c.address, runKind(c.kinds), c.hasKey ? c.keyHeader : "no key"].join(" ");
}

/** The usage key of the endpoint a model is on (`@k3f9x2ab:local`, the hub's `localUsageKey`), so a limit there holds only its work. */
export function endpointKey(name: string | undefined | null): string | undefined {
  const on = name == null ? undefined : connectionModel(name);
  return on && `${connectionCompany(on.connectionId)}:local`;
}

/** Who serves a model, by an added endpoint's own name: "Claude", "OpenAI", "Acme". */
export async function servedBy(tx: Tx, name: string): Promise<string> {
  const on = connectionModel(name);
  const [c] = on ? await tx<{ name: string }[]>`select name from ai_connections where id = ${on.connectionId}` : [];
  return c?.name ?? endpointNameOf(name);
}

/** The endpoints' own names, by the company a model of each has (`@k3f9x2ab`); read only when `models` has one of any. */
export async function endpointNames(tx: Tx, models: readonly string[]): Promise<Map<string, string>> {
  if (!models.some(isConnectionModel)) return new Map();
  const rows = await tx<{ id: string; name: string }[]>`select id, name from ai_connections`;
  return new Map(rows.map((r) => [connectionCompany(r.id), r.name]));
}

/** What Usage calls each of `models` that is on an endpoint, and the price it publishes (the hub's `usageOf`). */
export async function usageOf(tx: Tx, models: readonly string[]): Promise<EndpointModelOf> {
  const on = [...new Set(models)].flatMap((name) => connectionModel(name) ?? []);
  if (!on.length) return () => undefined;
  const rows = await tx<(Omit<RawModel, "id"> & { id: string | null; connection: string; name: string; asked: string })[]>`
    select c.id as connection, c.name, a.model as asked, m.id, m.facts, m.typed, m.gone, m.enabled, m.context, m.efforts
    from unnest(${tx.array(on.map((o) => o.connectionId), "text")}::text[], ${tx.array(on.map((o) => o.model), "text")}::text[]) as a(id, model)
    join ai_connections c on c.id = a.id left join ai_connection_models m on m.connection_id = a.id and m.id = a.model`;
  const byName = new Map(rows.map((r) => {
    const m = r.id === null ? undefined : modelOf({ ...r, id: r.id });
    return [connectionModelName(r.connection, r.asked), {
      company: connectionCompany(r.connection),
      companyName: r.name,
      modelName: m ? modelNameOf(m) : r.asked,
      ...(m?.facts.price === undefined ? {} : { price: m.facts.price }),
    }];
  }));
  return (model) => byName.get(model);
}

/** A model switched on, with its endpoint. */
export type AddedModel = { connection: Pick<ConnectionRow, "id" | "name">; model: ConnectionModelRow };

/** The models switched on, for the pickers, a spawn, the lead's Models list and Auto: by endpoint, then in its list's order. */
export async function addedModels(tx: Tx): Promise<AddedModel[]> {
  const rows = await tx<(RawModel & { cid: string; cname: string })[]>`
    select c.id as cid, c.name as cname, m.id, m.facts, m.typed, m.gone, m.enabled, m.context, m.efforts
    from ai_connection_models m join ai_connections c on c.id = m.connection_id where m.enabled = 1 order by lower(c.name), c.id, m.n`;
  return rows.map((r) => ({ connection: { id: r.cid, name: r.cname }, model: modelOf(r) }));
}

/** …as the pickers take them; `refused`: what a run said of a model, by its name. */
export const pickables = (added: readonly AddedModel[], refused: ReadonlyMap<string, string> = new Map()): AiModel[] =>
  added.map(({ connection: c, model: m }) => pickable(c, m, refused.get(connectionModelName(c.id, m.id))));
