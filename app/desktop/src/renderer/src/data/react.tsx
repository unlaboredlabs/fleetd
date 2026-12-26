// The data layer in React: one layer per hub (hubs.ts), read through selectors. `HubScope` puts one hub's layer under
// whatever it wraps, so a screen inside it reads and calls that hub and needs to know of no other.
import { hashKey, keepPreviousData, QueryClientProvider, useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { ToolInput, ToolName, ToolOutput } from "../../../shared/contracts";
import { FIRST_HUB, type HubId } from "../../../shared/hubs";
import { noneOwn } from "../../../shared/providers";
import type { HubSet, HubSetStore, HubView } from "./hubs";
import { callKey, type DataLayer } from "./queries";
import { selectLiveText, selectNotLive, type LiveAgent } from "./selectors";
import type { DataState } from "./store";

const DataContext = createContext<DataLayer | undefined>(undefined);
const HubContext = createContext<HubView | undefined>(undefined);
const HubsContext = createContext<HubSetStore | undefined>(undefined);

/** One hub's layer, and what it is (its id, label and colour), for everything inside. */
export const HubScope = ({ hub, children }: { hub: HubView; children: ReactNode }) => (
  <DataContext.Provider value={hub.layer}>
    <QueryClientProvider client={hub.layer.queryClient}>
      <HubSaid hub={hub}>{children}</HubSaid>
    </QueryClientProvider>
  </DataContext.Provider>
);

/**
 * The hub as it says it is: a fleetd cloud team paired with a code is the cloud's too, as its hub_info's `leftOut` says
 * (only fleetd cloud leaves tools out), so its Team, Billing and fleetd's computers show as on a team that came with
 * the account. The hubs kept stay as they are: signing out never drops a key the account didn't bring.
 */
const HubSaid = ({ hub, children }: { hub: HubView; children: ReactNode }) => {
  const said = (useLeftOut()?.length ?? 0) > 0;
  const shown = useMemo((): HubView => (said && hub.cloud !== true ? { ...hub, cloud: true, codePaired: true } : hub), [hub, said]);
  return <HubContext.Provider value={shown}>{children}</HubContext.Provider>;
};

/** Each hub's last word on what it leaves out, by the hub's id: kept through a refetch and a remount, never another's. */
const lastLeftOut = new Map<string, readonly string[]>();
const NONE: readonly string[] = [];
const noInput = {};

/** Forgets every hub's last word (tests). */
export const resetLeftOut = (): void => lastLeftOut.clear();

/**
 * The tools the hub in scope doesn't serve (hub_info's `leftOut`; fleetd cloud's self-update, restart, doctor, setup and
 * SSH machine add): while hub_info hasn't answered or keeps failing, the hub's last answer holds; undefined for a hub
 * never heard, which serves everything, so a self-run hub never looks like a cloud team.
 */
export const useLeftOut = (): readonly string[] | undefined => {
  const { hub } = useDataLayer();
  const info = useToolQuery("hub_info", noInput);
  const leftOut = info.data === undefined ? undefined : (info.data.leftOut ?? NONE);
  useEffect(() => {
    if (leftOut !== undefined) lastLeftOut.set(hub, leftOut);
  }, [hub, leftOut]);
  return leftOut ?? lastLeftOut.get(hub);
};

/** Every hub's layer, started by the set; the board each hub's sidebar marks need is read whatever is open. */
export const HubsProvider = ({ hubs, children }: { hubs: HubSetStore; children: ReactNode }) => {
  useEffect(() => hubs.start(), [hubs]);
  const list = useStore(hubs, (s) => s.hubs);
  return (
    <HubsContext.Provider value={hubs}>
      {list.map((hub) => (
        <HubScope key={hub.id} hub={hub}>
          <AlwaysOn />
        </HubScope>
      ))}
      {children}
    </HubsContext.Provider>
  );
};

/** One layer as the app's only hub: what a test, or a window with one hub, needs. */
export const DataProvider = ({ layer, children }: { layer: DataLayer; children: ReactNode }) => {
  useEffect(() => layer.start(), [layer]);
  const hubs = useMemo(
    (): HubSetStore => Object.assign(createStore<HubSet>()(() => ({ hubs: [{ id: layer.hub, label: "", layer }] })), { start: () => () => undefined }),
    [layer],
  );
  const hub = hubs.getState().hubs[0];
  if (hub === undefined) return null;
  return (
    <HubsContext.Provider value={hubs}>
      <HubScope hub={hub}>
        <AlwaysOn />
        {children}
      </HubScope>
    </HubsContext.Provider>
  );
};

const wholeBoard = {};

/** The read the live strips and agent counts depend on (the board), kept loaded whatever screen is open. */
const AlwaysOn = () => {
  useToolQuery("orders_board", wholeBoard);
  return null;
};

/** Whether what is on screen here is a fleetd cloud team's; false outside any hub's scope. */
export const useCloudTeam = (): boolean => useContext(HubContext)?.cloud === true;

/** Whether what is on screen here is a cloud team's with no machine of its own: what names or asks for one is left out. */
export const useNoOwnMachine = (): boolean => {
  const none = useData((d) => d.fresh && noneOwn(d.machines));
  return useCloudTeam() && none;
};

/** The hub of what is on screen here: the screen's, or a sidebar group's. */
export const useHub = (): HubView => {
  const hub = useContext(HubContext);
  if (hub === undefined) throw new Error("useHub outside a HubScope");
  return hub;
};

const noHubs: readonly HubView[] = [];

/** Every hub, in sidebar order. */
export const useHubs = (): readonly HubView[] => {
  const hubs = useContext(HubsContext);
  return useSyncExternalStore(hubs?.subscribe ?? (() => () => undefined), () => hubs?.getState().hubs ?? noHubs);
};

/** The hub set itself, for code that reads every hub's layer outside render (the Dock badge, the palette). */
export const useHubSet = (): HubSetStore | undefined => useContext(HubsContext);

/** Whether to say which hub something is on: only once there are several. */
export const useSeveralHubs = (): boolean => useHubs().length > 1;

/** The hub a link on screen here names: the one in scope, once there are several; with one, none does. */
export const useLinkHub = (): HubId | undefined => {
  const hub = useContext(HubContext);
  return useSeveralHubs() ? hub?.id : undefined;
};

/** `FIRST_HUB`'s layer keeps its keys as they were; another hub's are prefixed with its id (seen marks, last project). */
export const hubKey = (hub: string, key: string): string => (hub === FIRST_HUB ? key : `${hub}:${key}`);

/** Whether a hub's data is here: a part that can show without one (a chip in a window with no hub) asks first. */
export const useHasData = (): boolean => useContext(DataContext) !== undefined;

export const useDataLayer = (): DataLayer => {
  const layer = useContext(DataContext);
  if (layer === undefined) throw new Error("useDataLayer outside DataProvider");
  return layer;
};

/** Reads the store through a selector from ./selectors (memoized, so the value is stable between changes). */
export const useData = <T,>(selector: (s: DataState) => T): T => useStore(useDataLayer().store, selector);

const NO_STORE = createStore<DataState | undefined>(() => undefined);

/** useData where a hub's data may not be (a chip in a window with no hub): `selector` gets undefined there. */
export const useDataIf = <T,>(selector: (s: DataState | undefined) => T): T =>
  useStore(useContext(DataContext)?.store ?? NO_STORE, selector);

/** Fresh and connected: while the link is away a read keeps its answer and asks nothing. */
const linked = (s: DataState): boolean => s.fresh && s.hub.phase === "live";

/**
 * `tool(input)` as a query. It waits for a fresh connection (a call made before the resync would describe the
 * old one) and refetches when an event makes it stale. `keepPrevious` keeps the last input's answer on screen
 * while a new input's is on its way (`isPlaceholderData`), for a view that holds its frame across a filter change.
 */
export const useToolQuery = <T extends ToolName>(tool: T, input: ToolInput<T>, options?: { enabled?: boolean; keepPrevious?: boolean }) => {
  const layer = useDataLayer();
  const fresh = useStore(layer.store, linked);
  return useQuery({
    ...layer.toolQuery(tool, input),
    enabled: fresh && (options?.enabled ?? true),
    ...(options?.keepPrevious === true ? { placeholderData: keepPreviousData } : {}),
  });
};

/**
 * `tool(input)` a page at a time, for reads too long for one answer (a PR's files): `next` gives the input fields
 * that ask for the page after `page` (its offset or cursor), undefined after the last. Pages load on
 * `fetchNextPage`, never by themselves.
 */
export const useToolPages = <T extends ToolName>(
  tool: T,
  input: ToolInput<T>,
  next: (page: ToolOutput<T>) => Partial<ToolInput<T>> | undefined,
  options?: { enabled?: boolean },
) => {
  const layer = useDataLayer();
  const fresh = useStore(layer.store, linked);
  return useInfiniteQuery({
    queryKey: layer.toolQuery(tool, input).queryKey,
    queryFn: ({ pageParam }) => layer.toolQuery(tool, { ...(input as object), ...(pageParam as object) } as ToolInput<T>).queryFn(),
    initialPageParam: {} as Partial<ToolInput<T>>,
    getNextPageParam: next,
    enabled: fresh && (options?.enabled ?? true),
  });
};

/** `tool` for each of `inputs`, as one query each: a list whose length changes (the pages of a diff in view). */
export const useToolQueries = <T extends ToolName>(tool: T, inputs: readonly ToolInput<T>[]) => {
  const layer = useDataLayer();
  const fresh = useStore(layer.store, linked);
  return useQueries({ queries: inputs.map((input) => ({ ...layer.toolQuery(tool, input), enabled: fresh })) });
};

const NO_THREAD = { machineId: "", threadId: "", limit: 40 } as const;

/**
 * One agent's work, read-only: its newest steps (agent_work, read again on its thread's events) and the message it
 * is writing now, which the live feed streams while this is mounted. Undefined steps while the first read is out.
 */
export const useAgentWork = (agent: LiveAgent | undefined) => {
  const layer = useDataLayer();
  const thread = agent?.row.threadRef;
  const input = thread === undefined ? NO_THREAD : { machineId: thread.machineId, threadId: thread.threadId, limit: 40 };
  const query = useToolQuery("agent_work", input, { enabled: thread !== undefined });
  const workstreamId = agent?.row.workstreamId;
  useEffect(() => {
    if (workstreamId === undefined) return;
    layer.focus(workstreamId);
    return () => layer.focus(null);
  }, [layer, workstreamId]);
  const streaming = useData(selectLiveText(agent?.row.laneId ?? ""));
  return { steps: query.data?.steps, running: query.data?.running, streaming, error: query.error, hasThread: thread !== undefined };
};

/**
 * The number of the read whose answer the cache holds for `tool(input)` (DataLayer.readOf), or undefined while it
 * holds none. It changes on every answer, even one that says the same, which a query's own result doesn't signal.
 */
export const useReadOf = <T extends ToolName>(tool: T, input: ToolInput<T>): number | undefined => {
  const { queryClient, readOf } = useDataLayer();
  const key = callKey(tool, input);
  const hash = hashKey(key);
  const subscribe = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe((e) => {
        if (e.type === "updated" && e.query.queryHash === hash) onChange();
      }),
    [queryClient, hash],
  );
  return useSyncExternalStore(subscribe, () => (queryClient.getQueryData(key) === undefined ? undefined : readOf(tool, input)));
};

/** Whether what the cache holds for `tool(input)` is from before the last reconnect (DataState.held). */
const useHeld = <T extends ToolName>(tool: T, input: ToolInput<T>): DataState["held"] => {
  const held = useData((s) => s.held);
  const read = useReadOf(tool, input);
  return held !== undefined && read !== undefined && read <= held.reads ? held : undefined;
};

/**
 * A list's "Not live: reconnecting": no fresh connection, past the first connect's quiet seconds, or one so new that
 * the list still shows what it held through the drop.
 */
export const useNotLive = <T extends ToolName>(tool: T, input: ToolInput<T>): boolean => {
  const notLive = useData(selectNotLive);
  return useHeld(tool, input)?.said === true || notLive;
};

/** Whether what `tool(input)` says can be acted on: the link is up, and it was read on it, or never. */
export const useActable = <T extends ToolName>(tool: T, input: ToolInput<T>): boolean => {
  const up = useData(linked);
  return useHeld(tool, input) === undefined && up;
};

/**
 * Times the section `name` (dotted: `settings.bot.ai`) from its first render until `shown`, its data on screen, once
 * per mount, with the calls of `tools` answered meanwhile; the workspace keeps it when slow (data/timings.ts).
 */
export const useSectionShown = (name: string, shown: boolean, tools: readonly ToolName[]): void => {
  const layer = useContext(DataContext);
  const [opened] = useState(() => layer?.timings.now());
  const done = useRef(false);
  useEffect(() => {
    if (!shown || done.current || layer === undefined || opened === undefined) return;
    done.current = true;
    layer.timings.shown(name, opened, tools);
  }, [shown, layer, name, opened, tools]);
};
