// fleetd's ids in words a person reads ("T5945 finished W890"), by name: the desktop's RefChip on the phone. An agent's
// or an order's title as the workspace has it now, from the open orders or read once; a plain word for one that is gone
// or a kind with no name. Drawn inside a Text, a weight above the words around it, in their own colour. The id stays in
// what a bubble's Copy takes, the words as written.
import { Fragment, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { StyleSheet, Text } from "react-native";
import { refWord, splitRefs, type Ref } from "../../../desktop/src/shared/refs";
import type { OrderCard } from "../desktop";
import { HubStoreContext, SessionContext } from "../hubContext";
import type { Session } from "../session";

/** Titles read once per workspace session: id → title, or null for one the workspace doesn't have. */
const read = new WeakMap<Session, Map<string, string | null>>();
const reading = new WeakMap<Session, Map<string, Promise<void>>>();

/** When a read that failed (offline, a timeout) may be tried again: until then the chip says its plain word. */
const missed = new WeakMap<Session, Map<string, number>>();
const MISS_MS = 30_000;

const known = (session: Session, id: string): string | null | undefined => read.get(session)?.get(id);
const resting = (session: Session, id: string): boolean => (missed.get(session)?.get(id) ?? 0) > Date.now();

const readTitle = (session: Session, r: Ref): Promise<void> => {
  const busy = reading.get(session) ?? new Map<string, Promise<void>>();
  reading.set(session, busy);
  const going = busy.get(r.id);
  if (going !== undefined) return going;
  const keep = (title: string | null) => {
    const titles = read.get(session) ?? new Map<string, string | null>();
    read.set(session, titles);
    titles.set(r.id, title);
  };
  // Only a workspace that says it has no such thing is an answer: a dropped link or a timeout is read again, once
  // MISS_MS has passed, rather than on each redraw while the workspace errors.
  const gone = (error: { code: string }) => {
    if (error.code === "not_found") keep(null);
    else miss();
  };
  const miss = () => {
    const misses = missed.get(session) ?? new Map<string, number>();
    missed.set(session, misses);
    misses.set(r.id, Date.now() + MISS_MS);
  };
  const call =
    r.kind === "agent"
      ? session.call("task_get", { taskId: r.id }).then((x) => (x.ok ? keep(x.output.task.title) : gone(x.error)))
      : session.call("order_get", { workstreamId: r.id }).then((x) => (x.ok ? keep(x.output.order.title) : gone(x.error)));
  const done = call.catch(miss).finally(() => busy.delete(r.id));
  busy.set(r.id, done);
  return done;
};

const sameTitles = (a: readonly (string | undefined)[], b: readonly (string | undefined)[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const EMPTY_TITLES: readonly (string | undefined)[] = [];
const noSubscribe = () => () => undefined;

interface OrderIndex {
  readonly orders: Map<string, string>;
  readonly agents: Map<string, string>;
}

const orderIndexCache = new WeakMap<readonly OrderCard[], OrderIndex>();

const indexOrders = (orders: readonly OrderCard[]): OrderIndex => {
  const cached = orderIndexCache.get(orders);
  if (cached !== undefined) return cached;
  const orderMap = new Map<string, string>();
  const agentMap = new Map<string, string>();
  for (const o of orders) {
    orderMap.set(o.workstreamId, o.title);
    for (const l of o.lanes) {
      if (l.taskId !== undefined && !agentMap.has(l.taskId)) agentMap.set(l.taskId, l.title);
    }
  }
  const built: OrderIndex = { orders: orderMap, agents: agentMap };
  orderIndexCache.set(orders, built);
  return built;
};

/** Each id's title, live, in order; undefined while it is read or when it can't be known. */
const useTitles = (refs: readonly Ref[]): readonly (string | undefined)[] => {
  const session = useContext(SessionContext) ?? undefined;
  const store = useContext(HubStoreContext);
  const cache = useRef<readonly (string | undefined)[]>(EMPTY_TITLES);
  const active = refs.length > 0 && store !== null;
  const open = useSyncExternalStore(active ? store.subscribe : noSubscribe, () => {
    if (!active) return EMPTY_TITLES;
    const idx = indexOrders(store.getState().orders);
    const next = refs.map((r) => (r.kind === "order" ? idx.orders.get(r.id) : r.kind === "agent" ? idx.agents.get(r.id) : undefined));
    if (sameTitles(cache.current, next)) return cache.current;
    cache.current = next;
    return next;
  });
  const [, setRead] = useState(0);
  // What still needs a read, as its ids: the effect runs again only when that changes, never on a redraw alone.
  const wanted = (session === undefined || refs.length === 0 ? [] : refs.filter((r, i) => open[i] === undefined && (r.kind === "agent" || r.kind === "order") && known(session, r.id) === undefined && !resting(session, r.id)))
    .map((r) => `${r.kind}:${r.id}`)
    .join(" ");
  useEffect(() => {
    if (session === undefined || wanted === "") return;
    let live = true;
    const reads = wanted.split(" ").map((w) => {
      const [kind, id = ""] = w.split(":");
      return readTitle(session, { id, kind: kind === "order" ? "order" : "agent", opens: false });
    });
    void Promise.all(reads).then(() => {
      if (live) setRead((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [session, wanted]);
  if (refs.length === 0) return EMPTY_TITLES;
  return refs.map((r, i) => open[i] ?? (session === undefined ? undefined : (known(session, r.id) ?? undefined)));
};

const isRef = (r: string | Ref): r is Ref => typeof r !== "string";

/**
 * The runs of `text` the phone names: a decision's or a file's id stays as written, as "D1" or "F12" is as often
 * something else and a bubble doesn't know its bot to look it up (the desktop's chip checks).
 */
const namedRuns = (text: string): Array<string | Ref> =>
  splitRefs(text).map((r) => (typeof r !== "string" && (r.kind === "decision" || r.kind === "file") ? r.id : r));

/**
 * Words with fleetd's ids in them as a string with their names, for what a Text can't hold: an accessibility label,
 * which VoiceOver reads out (a chats list's row).
 */
export const useSpoken = (text: string): string => {
  const runs = useMemo(() => namedRuns(text), [text]);
  const refs = useMemo(() => runs.filter(isRef), [runs]);
  const titles = useTitles(refs);
  if (refs.length === 0) return runs.join("");
  let i = 0;
  return runs.map((r) => (typeof r === "string" ? r : (titles[i++] ?? refWord(r)))).join("");
};

/** One id by its name (inside a Text); `plain`, in the words' own weight (a chats list's preview). */
export function Name({ of, plain = false }: { of: Ref; plain?: boolean }) {
  // By its id and kind: a bubble draws a new `of` each time, which mustn't count as a new id.
  const { id, kind, opens } = of;
  const refs = useMemo(() => [{ id, kind, opens }], [id, kind, opens]);
  const [title] = useTitles(refs);
  return <Text style={title === undefined || plain ? undefined : styles.name}>{title ?? refWord(of)}</Text>;
}

/** Words with fleetd's ids in them by name (inside a Text). */
export function Names({ text, plain = false }: { text: string; plain?: boolean }) {
  const runs = useMemo(() => namedRuns(text), [text]);
  if (runs.every((r) => typeof r === "string")) return <>{runs.join("")}</>;
  return (
    <>
      {runs.map((r, i) => (typeof r === "string" ? <Fragment key={i}>{r}</Fragment> : <Name key={i} of={r} plain={plain} />))}
    </>
  );
}

const styles = StyleSheet.create({
  name: { fontWeight: "600" },
});
